const fs = require('node:fs');
const path = require('node:path');
const { findLock, mongooseVersion } = require('./lockfile');
const { runNpm } = require('./npm');
const { dependenciesOf, readManifest, workspaceRootOf } = require('./packages');
const { folderName } = require('./text');
const { inDir } = require('./tree');

const INSTALL_TIMEOUT_MS = 5 * 60_000;
// Lines that carry the cause, for npm, pnpm and yarn. Yarn uses YN0000 for progress.
const ERROR_LINE = /\berr(?:or)?\b|ERR_|YN(?!0000)\d{4}/i;
// Exact versions, so that a release of a package manager cannot change a result.
const YARN_1 = '1.22.22';
const YARN_4 = '4.19.0';
const PNPM = { 7: '7.33.7', 8: '8.15.9', 10: '10.34.10' };
// Yarn would otherwise not create node_modules, which the old code needs, and would
// leave its state file in the repository.
const YARN_SETTINGS = {
  YARN_NODE_LINKER: 'node-modules',
  YARN_ENABLE_TELEMETRY: '0',
  YARN_INSTALL_STATE_PATH: 'node_modules/.yarn-install-state.gz',
};
const EXACT_VERSION = /^(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+|$)/;
// The pnpm release that reads each lockfile format without rewriting it.
const PNPM_FOR_LOCKFILE = { 5: PNPM[7], 6: PNPM[8], 9: PNPM[10] };

// Only the project and its workspace root count. A mongoose further up belongs to
// something else and may be another version.
function installedVersion(tree, root, dir) {
  const manifest = [dir, workspaceRootOf(tree, dir)]
    .filter((place) => place !== undefined)
    .map((place) => path.join(root, place, 'node_modules', 'mongoose', 'package.json'))
    .find((file) => fs.existsSync(file));
  return manifest && JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
}

function pinnedManager(tree, dir, name) {
  try {
    const { packageManager = '' } = JSON.parse(tree.read(inDir(dir, 'package.json')));
    const [manager, version] = packageManager.split('@');
    return manager === name ? version?.match(EXACT_VERSION)?.[1] : undefined;
  } catch {
    return undefined;
  }
}

function pnpmCommand(tree, lock) {
  const format = tree.read(lock.file).match(/^lockfileVersion:\s*'?(\d+)/m)?.[1];
  const version = pinnedManager(tree, lock.dir, 'pnpm') ?? PNPM_FOR_LOCKFILE[format] ?? PNPM[10];
  const isWorkspace = tree.has(inDir(lock.dir, 'pnpm-workspace.yaml'));
  return {
    package: `pnpm@${version}`,
    // Without this, pnpm could pick up a workspace further up.
    args: ['install', '--frozen-lockfile', '--ignore-scripts', ...(isWorkspace ? [] : ['--ignore-workspace'])],
  };
}

function yarnCommand(tree, lock) {
  const isClassic = tree.read(lock.file).includes('# yarn lockfile v1');
  if (isClassic) {
    return { package: `yarn@${YARN_1}`, args: ['install', '--frozen-lockfile', '--ignore-scripts', '--non-interactive'] };
  }
  const version = pinnedManager(tree, lock.dir, 'yarn') ?? YARN_4;
  return { package: `@yarnpkg/cli-dist@${version}`, args: ['install', '--immutable', '--mode=skip-build'] };
}

// Install scripts never run: BackSafe does not need them.
function installCommand(tree, lock) {
  const quiet = ['--ignore-scripts', '--no-audit', '--no-fund'];
  if (!lock) return { file: 'npm', args: ['install', '--no-save', '--no-package-lock', ...quiet] };
  if (lock.manager === 'npm') return { file: 'npm', args: ['ci', ...quiet] };
  const command = lock.manager === 'pnpm' ? pnpmCommand(tree, lock) : yarnCommand(tree, lock);
  return { file: 'npx', args: ['--yes', command.package, ...command.args] };
}

const REFUSED = /\bE40[13]\b|ENEEDAUTH|ERR_PNPM_FETCH_40[13]|\b40[13] (?:Unauthorized|Forbidden)|YN0041/;
const PRIVATE_REGISTRIES = 'https://github.com/puneetnith28/backsafe/blob/main/docs/SUPPORT.md#private-registries';
const EMPTY_LINE = /^(?:npm error|npm ERR!)?$/;
const MAX_ERROR_LINES = 3;

function hintFor(output) {
  const host = output.match(/getaddrinfo \w+ ([\w.-]+)/)?.[1];
  if (host) return ` Add ${host} to the egress of the check.`;
  return REFUSED.test(output) ? ` A registry refused access. See ${PRIVATE_REGISTRIES}` : '';
}

function failureOf(result) {
  if (result.error) return result.error.code === 'ETIMEDOUT' ? 'it took too long' : result.error.message;
  const lines = `${result.stderr}\n${result.stdout}`.split('\n').map((line) => line.trim()).filter((line) => !EMPTY_LINE.test(line));
  const errors = lines.filter((line) => ERROR_LINE.test(line));
  return (errors.length > 0 ? errors : lines).slice(0, MAX_ERROR_LINES).join(' ') + hintFor(`${result.stderr}\n${result.stdout}`);
}

// Yarn 2 and later reformat every package.json they read. Returns a function that undoes it.
function keepManifests(tree, root) {
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const before = tree.files
    .filter((file) => path.posix.basename(file) === 'package.json' && fs.existsSync(path.join(root, file)))
    .map((file) => ({ file, content: read(file) }));
  return () => {
    for (const { file, content } of before) {
      if (read(file) !== content) fs.writeFileSync(path.join(root, file), content);
    }
  };
}

// Installs a project the way its lockfile says. Returns a note when it had to guess.
function installProject({ tree, root, project }) {
  const lock = findLock(tree, project);
  const dir = lock?.dir ?? project.dir;
  const { file, args } = installCommand(tree, lock);
  const place = dir === '.' ? 'the project' : dir;
  const restoreManifests = keepManifests(tree, root);
  const result = runNpm(file, args, {
    cwd: path.join(root, dir),
    encoding: 'utf8',
    env: { ...process.env, ...YARN_SETTINGS },
    timeout: INSTALL_TIMEOUT_MS,
  });
  restoreManifests();
  if (result.status !== 0) throw new Error(`installing the dependencies of ${place} failed: ${failureOf(result)}`);
  if (!installedVersion(tree, root, project.dir)) throw new Error(`mongoose is missing after installing the dependencies of ${place}`);
  return {
    dir,
    note: lock ? undefined : `${folderName(project.dir)} has no lockfile, so the newest versions its package.json allows were installed.`,
  };
}

// Whether the old code needs packages other than those installed for the new code.
function hasOtherDependencies({ oldTree, newTree, oldProject, project }) {
  const lockOf = (tree, { dir }) => {
    const lock = findLock(tree, { dir });
    return lock && tree.read(lock.file);
  };
  const declared = (tree, { dir }) => JSON.stringify(dependenciesOf(readManifest(tree, dir)));
  return lockOf(oldTree, oldProject) !== lockOf(newTree, project) || declared(oldTree, oldProject) !== declared(newTree, project);
}

// Packages that were installed earlier can be older than the lockfile, on someone's own computer.
function ensureInstalled(options) {
  const { tree, root, project } = options;
  const installed = installedVersion(tree, root, project.dir);
  if (!installed) return installProject(options);
  const locked = mongooseVersion(tree, project);
  if (EXACT_VERSION.test(locked) && locked !== installed) {
    throw new Error(`${folderName(project.dir)} asks for mongoose ${locked}, but ${installed} is installed. Install the dependencies, then run this again.`);
  }
  return {};
}

// The entries of a node_modules folder, with scoped packages listed one by one.
function entriesOf(modules) {
  return fs.readdirSync(modules).flatMap((name) => {
    if (name.startsWith('.')) return [];
    if (!name.startsWith('@')) return [name];
    return fs.readdirSync(path.join(modules, name)).map((child) => path.join(name, child));
  });
}

// Where an entry of the new node_modules should point to for the old code.
// Packages of the same monorepo must lead to their old version.
function targetFor(entry, root, oldRoot) {
  const real = fs.realpathSync(entry);
  const inside = path.relative(fs.realpathSync(root), real);
  const isLocal = !inside.startsWith('..') && !path.isAbsolute(inside) && !inside.split(path.sep).includes('node_modules');
  return isLocal ? path.join(oldRoot, inside) : real;
}

function linkFolder({ root, oldRoot, dir, oldDir }) {
  const modules = path.join(root, dir, 'node_modules');
  const target = path.join(oldRoot, oldDir, 'node_modules');
  if (!fs.existsSync(modules) || !fs.existsSync(path.join(oldRoot, oldDir)) || fs.existsSync(target)) return;
  for (const name of entriesOf(modules)) {
    const link = path.join(target, name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try {
      // Windows allows junctions without special rights. Other systems ignore the type.
      fs.symlinkSync(targetFor(path.join(modules, name), root, oldRoot), link, 'junction');
    } catch (error) {
      // A dangling link in node_modules is not needed by anything that works.
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

// Lets the old code use the packages that are already installed for the new code.
// `separate` lists the old folders that got their own installation.
function linkDependencies({ root, oldRoot, newTree, oldTree, projects, separate }) {
  const movedTo = new Map(projects.filter((p) => p.oldProject).map((p) => [p.dir, p.oldProject.dir]));
  const dirs = newTree.files
    .filter((file) => path.posix.basename(file) === 'package.json' && !file.includes('node_modules/'))
    .map((file) => path.posix.dirname(file));
  for (const dir of dirs) {
    const oldDir = movedTo.get(dir) ?? dir;
    const covering = findLock(oldTree, { dir: oldDir })?.dir ?? oldDir;
    if (!separate.includes(covering)) linkFolder({ root, oldRoot, dir, oldDir });
  }
}

module.exports = { ensureInstalled, failureOf, hasOtherDependencies, installCommand, installProject, linkDependencies };
