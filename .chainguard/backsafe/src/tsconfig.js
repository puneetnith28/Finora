const path = require('node:path');
const { splitSpecifier } = require('./packages');
const { ancestors, inDir } = require('./tree');
const { parseJsonWithComments } = require('./source');

const CONFIG_NAMES = ['tsconfig.json', 'jsconfig.json'];
const MAX_EXTENDS = 10;

function parse(tree, file) {
  try {
    return parseJsonWithComments(tree.read(file));
  } catch {
    // The loader reports a broken file if a model needs it.
    return {};
  }
}

// `extends` may point to a file, or to a package of this repository.
function extendedFile(tree, dir, name, packages) {
  const { name: packageName, rest } = splitSpecifier(name);
  const base = name.startsWith('.') ? inDir(dir, name) : packages.has(packageName) && inDir(packages.get(packageName).dir, rest || 'tsconfig.json');
  return [base, `${base}.json`].find((candidate) => candidate && tree.has(candidate));
}

// The closest file that sets an option wins.
function compilerOptions(tree, file, packages, depth = 0) {
  if (depth > MAX_EXTENDS) return {};
  const config = parse(tree, file);
  const dir = path.posix.dirname(file);
  const inherited = [config.extends ?? []]
    .flat()
    .filter((name) => typeof name === 'string')
    .map((name) => extendedFile(tree, dir, name, packages))
    .filter(Boolean)
    .map((name) => compilerOptions(tree, name, packages, depth + 1));
  const { baseUrl, paths } = config.compilerOptions ?? {};
  const own = {
    ...(typeof baseUrl === 'string' && { baseUrl: inDir(dir, baseUrl) }),
    ...(paths && { paths, pathsDir: dir }),
  };
  return Object.assign({}, ...inherited, own);
}

function configFor(tree, file) {
  for (const dir of ancestors(file)) {
    const name = CONFIG_NAMES.map((base) => inDir(dir, base)).find((candidate) => tree.has(candidate));
    if (name) return name;
  }
  return undefined;
}

// The places an import may point to because of `paths` or `baseUrl`.
function aliasTargets({ baseUrl, paths = {}, pathsDir }, specifier) {
  const targets = [];
  for (const [pattern, replacements] of Object.entries(paths)) {
    const [prefix, suffix] = pattern.split('*');
    const exact = suffix === undefined;
    const matches = exact
      ? specifier === pattern
      : specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix);
    if (!matches) continue;
    const rest = exact ? '' : specifier.slice(prefix.length, specifier.length - suffix.length);
    for (const replacement of replacements) targets.push(inDir(baseUrl ?? pathsDir, replacement.replace('*', () => rest)));
  }
  if (baseUrl) targets.push(inDir(baseUrl, specifier));
  return targets;
}

module.exports = { aliasTargets, compilerOptions, configFor };
