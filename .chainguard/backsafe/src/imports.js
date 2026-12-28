const { isBuiltin } = require('node:module');
const path = require('node:path');
const { dependenciesOf, entryOf, localPackages, readManifest, sourcePathsOf, splitSpecifier } = require('./packages');
const { ancestors, inDir } = require('./tree');
const { stripComments } = require('./source');
const { aliasTargets, compilerOptions, configFor } = require('./tsconfig');

const IMPORT_FORMS = [
  /\bfrom\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*(['"])([^'"\n]+)\1/g,
  /\b(?:require|import)\s*\(\s*(['"`])([^'"`$\n]+)\1\s*[,)]/g,
];
const EXTENSIONS = ['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts', '.jsx', '.tsx', '.json'];
const TYPESCRIPT_SOURCE = { '.js': ['.ts', '.tsx'], '.cjs': ['.cts'], '.mjs': ['.mts'] };
const MODULE_SYNTAX = /^\s*(?:import\s*[\w$*{'"]|export\s+[\w$*{]|export\s*[*{])/m;
const LOOKS_LOCAL = /^(?:\.\.?(?:\/|$)|\/|~|#|@\/)/;

function specifiersIn(source) {
  const code = stripComments(source);
  return new Set(IMPORT_FORMS.flatMap((form) => [...code.matchAll(form)].map((match) => match[2])));
}

function resolveFile(tree, target) {
  if (tree.has(target)) return target;
  const { dir, name, ext } = path.posix.parse(target);
  const candidates = [
    ...(TYPESCRIPT_SOURCE[ext] ?? []).map((extension) => inDir(dir || '.', name + extension)),
    ...EXTENSIONS.map((extension) => target + extension),
    ...EXTENSIONS.map((extension) => inDir(target, `index${extension}`)),
  ];
  return candidates.find((candidate) => tree.has(candidate));
}

function createImports(tree) {
  const packages = localPackages(tree);
  const optionsByConfig = new Map();
  const directByFile = new Map();

  function optionsFor(file) {
    const config = configFor(tree, file);
    if (!config) return {};
    if (!optionsByConfig.has(config)) optionsByConfig.set(config, compilerOptions(tree, config, packages));
    return optionsByConfig.get(config);
  }

  // A package of this repository. Build output is usually not committed, so its
  // source is followed instead.
  function resolvePackage(specifier) {
    const { name, rest } = splitSpecifier(specifier);
    const found = packages.get(name);
    if (!found) return undefined;
    const entry = entryOf(found.manifest, rest);
    const file = resolveFile(tree, inDir(found.dir, entry));
    if (file) return { file };
    return resolveSource(found.dir, entry, specifier);
  }

  // A build file that does not exist yet. `unbuilt` is the name the import is known by.
  function resolveSource(dir, entry, unbuilt) {
    const source = sourcePathsOf(entry).map((target) => resolveFile(tree, inDir(dir, target))).find(Boolean);
    return source ? { file: source, unbuilt } : { unresolved: true };
  }

  function resolveRelative(specifier, from) {
    const target = inDir(path.posix.dirname(from), specifier);
    const file = resolveFile(tree, target);
    if (file) return { file };
    const dir = ancestors(target).find((folder) => tree.has(inDir(folder, 'package.json')));
    return dir ? resolveSource(dir, path.posix.relative(dir, target), `./${target}`) : { unresolved: true };
  }

  // An import that no package.json above declares is probably an alias, set up in a
  // way that cannot be read here.
  function isUndeclared(specifier, from) {
    const manifests = ancestors(from).map((dir) => readManifest(tree, dir)).filter(Boolean);
    if (manifests.length === 0 || isBuiltin(specifier)) return false;
    const { name } = splitSpecifier(specifier);
    return !manifests.some((manifest) => Object.values(dependenciesOf(manifest)).some((list) => name in list));
  }

  // Returns { file }, { unresolved: true } for local code, or {} for a package.
  function resolve(specifier, from) {
    if (/^\.\.?(?:\/|$)/.test(specifier)) return resolveRelative(specifier, from);
    for (const target of aliasTargets(optionsFor(from), specifier)) {
      const file = resolveFile(tree, target);
      if (file) return { file };
    }
    const local = resolvePackage(specifier);
    if (local) return local;
    return LOOKS_LOCAL.test(specifier) || isUndeclared(specifier, from) ? { unresolved: true } : {};
  }

  function directImports(file) {
    if (!directByFile.has(file)) {
      const source = file.endsWith('.json') ? '' : tree.read(file) ?? '';
      directByFile.set(file, [...specifiersIn(source)].map((specifier) => ({ specifier, ...resolve(specifier, file) })));
    }
    return directByFile.get(file);
  }

  // Everything a file loads from this repository, including itself.
  function closureOf(start) {
    const files = new Set([start]);
    const unresolved = new Set();
    for (const file of files) {
      for (const found of directImports(file)) {
        if (found.file) files.add(found.file);
        if (found.unresolved) unresolved.add(found.specifier);
      }
    }
    return { files, unresolved: [...unresolved] };
  }

  // The imports in these files that lead to build output that does not exist, with
  // the source of each. Relative imports are written from the top of the repository.
  function unbuiltIn(files) {
    const found = [...files].flatMap(directImports).filter(({ unbuilt }) => unbuilt);
    return Object.fromEntries(found.map(({ unbuilt, file }) => [unbuilt, file]));
  }

  // JavaScript that uses `import` in a package Node.js reads as CommonJS was written
  // for a compiler such as Babel, and may leave out file extensions.
  function needsCompiler(file) {
    if (!/\.jsx?$/.test(file) || !MODULE_SYNTAX.test(stripComments(tree.read(file) ?? ''))) return false;
    const closest = ancestors(file).map((dir) => readManifest(tree, dir)).find(Boolean);
    return closest?.type !== 'module';
  }

  const importedBy = (file) => directImports(file).map((found) => found.file).filter(Boolean);

  return { closureOf, importedBy, needsCompiler, optionsFor, unbuiltIn };
}

module.exports = { createImports };
