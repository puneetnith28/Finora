const path = require('node:path');
const { ancestors, inDir } = require('./tree');

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const BUILD_FOLDERS = new Set(['dist', 'build', 'lib', 'out', 'es', 'esm', 'cjs']);

function readManifest(tree, dir) {
  try {
    return JSON.parse(tree.read(inDir(dir, 'package.json')));
  } catch {
    // findProjects reports a package.json that cannot be parsed.
    return undefined;
  }
}

const dependenciesOf = (manifest) =>
  Object.fromEntries(DEPENDENCY_FIELDS.map((field) => [field, manifest?.[field] ?? {}]));

// The packages of this repository that have a name, by that name.
function localPackages(tree) {
  const packages = new Map();
  for (const file of tree.files) {
    if (path.posix.basename(file) !== 'package.json' || file.includes('node_modules/')) continue;
    const dir = path.posix.dirname(file);
    const manifest = readManifest(tree, dir);
    if (manifest?.name) packages.set(manifest.name, { dir, manifest });
  }
  return packages;
}

// Splits `@scope/name/some/file` into the package name and the rest.
function splitSpecifier(specifier) {
  const parts = specifier.split('/');
  const length = specifier.startsWith('@') ? 2 : 1;
  return { name: parts.slice(0, length).join('/'), rest: parts.slice(length).join('/') };
}

// The file an `exports` or `main` entry stands for. Every condition leads to the same source.
function pickFile(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return undefined;
  return pickFile(value.require ?? value.import ?? value.node ?? value.default);
}

function exportedFile(exported, rest) {
  if (typeof exported === 'string' || !Object.keys(exported ?? {}).some((key) => key.startsWith('.'))) {
    return rest ? undefined : pickFile(exported);
  }
  const wanted = rest ? `./${rest}` : '.';
  if (wanted in exported) return pickFile(exported[wanted]);
  for (const [key, value] of Object.entries(exported)) {
    const [start, end] = key.split('*');
    if (end === undefined || !wanted.startsWith(start) || !wanted.endsWith(end)) continue;
    return pickFile(value)?.replaceAll('*', wanted.slice(start.length, wanted.length - end.length));
  }
  return undefined;
}

// The file inside a package that an import of `rest` leads to.
const entryOf = (manifest, rest) => exportedFile(manifest.exports, rest) ?? (rest || manifest.main || 'index');

// Where the source of a build file usually is, without an extension.
function sourcePathsOf(file) {
  const steps = path.posix.normalize(file).split('/');
  const start = steps.findIndex((step) => !BUILD_FOLDERS.has(step));
  if (start < 1) return [];
  const source = steps.slice(start).join('/').replace(/\.[cm]?js$/, '');
  return [`src/${source}`, source];
}

function workspacePatterns(tree, dir) {
  const pnpm = tree.read(inDir(dir, 'pnpm-workspace.yaml'));
  if (pnpm !== undefined) {
    const list = pnpm.match(/^packages:\s*(\[[^\]]*\]|(?:\n\s*(?:-|#).*)+)/m)?.[1] ?? '';
    return [...list.replace(/#.*/g, '').matchAll(/['"]?([^\s'",[\]-][^\s'",[\]]*)['"]?/g)].map((match) => match[1]);
  }
  const { workspaces } = readManifest(tree, dir) ?? {};
  const patterns = Array.isArray(workspaces) ? workspaces : workspaces?.packages;
  return Array.isArray(patterns) ? patterns : [];
}

function matches(pattern, dir) {
  const source = pattern
    .replace(/^\.\//, '')
    .replace(/\/$/, '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/?|\*/g, (star) => (star === '*' ? '[^/]*' : '(?:.*/)?'))
    .replace(/\(\?:\.\*\/\)\?$/, '.*');
  return new RegExp(`^${source}$`).test(dir);
}

// The closest folder above whose workspaces include this one.
function workspaceRootOf(tree, dir) {
  return ancestors(inDir(dir, 'package.json')).slice(1).find((root) => {
    const relative = root === '.' ? dir : dir.slice(root.length + 1);
    const patterns = workspacePatterns(tree, root);
    const excluded = patterns.some((pattern) => pattern.startsWith('!') && matches(pattern.slice(1), relative));
    return !excluded && patterns.some((pattern) => matches(pattern, relative));
  });
}

module.exports = { dependenciesOf, entryOf, localPackages, readManifest, sourcePathsOf, splitSpecifier, workspaceRootOf };
