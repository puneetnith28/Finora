const { workspaceRootOf } = require('./packages');
const { ancestors, inDir } = require('./tree');

const LOCKFILES = [
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
];

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// The lockfile that covers a project: its own, or that of its workspace root.
function findLock(tree, project) {
  for (const dir of [project.dir, workspaceRootOf(tree, project.dir)]) {
    const found = dir !== undefined && LOCKFILES.find(([name]) => tree.has(inDir(dir, name)));
    if (found) return { manager: found[1], dir, file: inDir(dir, found[0]) };
  }
  return undefined;
}

const relativeTo = (parent, dir) => {
  if (parent === dir) return '.';
  return parent === '.' ? dir : dir.slice(parent.length + 1);
};

function fromNpm(text, member) {
  const packages = parseJson(text)?.packages ?? {};
  return ancestors(inDir(member, 'package.json'))
    .map((dir) => packages[inDir(dir, 'node_modules/mongoose')]?.version)
    .find(Boolean);
}

function fromYarn(text, member, range) {
  const entries = [...text.matchAll(/^("?[^\s#].*):\n\s+version:?\s+"?([^"\s]+)"?/gm)]
    .map(([, names, version]) => ({ names: names.replaceAll('"', '').split(/,\s*/), version }))
    .filter(({ names }) => names.some((name) => name.startsWith('mongoose@')));
  const exact = entries.find(({ names }) => names.some((name) => name.replace('@npm:', '@') === `mongoose@${range}`));
  return (exact ?? entries[0])?.version;
}

function fromPnpm(text, member) {
  const importers = text.match(/^importers:\n([\s\S]*?)(?=^\S)/m)?.[1];
  // Without `importers`, the lockfile describes a single project.
  let section = importers === undefined ? text : undefined;
  if (importers !== undefined) {
    section = importers
      .split(/^ {2}(?=\S)/m)
      .find((part) => part.split(':\n', 1)[0].replace(/^['"]|['"]$/g, '') === member);
  }
  return section?.match(/^\s+mongoose:(?:\n\s+specifier:.*)?(?:\n\s+version:)?\s+([^\s(_]+)/m)?.[1];
}

const READERS = { npm: fromNpm, yarn: fromYarn, pnpm: fromPnpm };

// The locked version, or the range from package.json when nothing is locked.
function mongooseVersion(tree, project) {
  const lock = findLock(tree, project);
  if (!lock) return project.range;
  return READERS[lock.manager](tree.read(lock.file), relativeTo(lock.dir, project.dir), project.range) ?? project.range;
}

module.exports = { findLock, mongooseVersion };
