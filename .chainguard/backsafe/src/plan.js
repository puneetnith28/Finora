const path = require('node:path');
const { createImports } = require('./imports');
const { findModels, findProjects, isModelFile, modelNames } = require('./discover');
const { mongooseVersion } = require('./lockfile');
const { selectModels } = require('./select');
const { ancestors, createTree, inDir } = require('./tree');

const OVERRIDE = 'BACKSAFE_MODELS';

function selectedByUser(git, value) {
  const globs = (value ?? '').split(',').map((glob) => glob.trim()).filter(Boolean);
  if (globs.length === 0) return undefined;
  const files = git.files(globs);
  if (files.length === 0) throw new Error(`${OVERRIDE} (${globs.join(', ')}) matches no tracked file`);
  return files;
}

// The project that held these models before the change. Its package.json may have
// moved, or the models may have belonged to another package.
function findOldProject({ project, own, projects, oldProjects, oldTree, changes }) {
  const at = (wanted) => oldProjects.find(({ dir }) => dir === wanted);
  const manifest = inDir(project.dir, 'package.json');
  const moved = changes.find((change) => change.path === manifest && change.from);
  const found = moved ? at(path.posix.dirname(moved.from)) : at(project.dir);
  if (found) return found;
  const oldFiles = own
    .map(({ file }) => changes.find((change) => change.path === file && change.from)?.from ?? file)
    .filter((file) => oldTree.has(file));
  const covering = oldFiles.map((file) => ancestors(file).map(at).find(Boolean)).find(Boolean);
  if (covering) return covering;
  const vanished = oldProjects.filter(({ dir }) => !projects.some((current) => current.dir === dir));
  return vanished.length === 1 ? vanished[0] : undefined;
}

function planProject({ project, projects, models, oldProjects, oldTree, newTree, changes, imports }) {
  const own = models.filter((model) => model.project === project.dir);
  const oldProject = findOldProject({ project, own, projects, oldProjects, oldTree, changes });
  const versions = {
    old: oldProject && mongooseVersion(oldTree, oldProject),
    new: mongooseVersion(newTree, project),
  };
  const upgraded = Boolean(versions.old) && versions.old !== versions.new;
  const selected = upgraded
    ? own.map((model) => ({
        ...model,
        reason: `mongoose changed from ${versions.old} to ${versions.new}`,
        imports: [...imports.closureOf(model.file).files],
      }))
    : selectModels({ models: own, changes, imports });
  return { dir: project.dir, range: project.range, oldProject, versions, upgraded, found: own.length, models: selected };
}

// Schemas and models that changed but that no project can load.
function uncovered({ schemas, orphans, models, changes, imports }) {
  const reachable = new Set(models.flatMap((model) => [...imports.closureOf(model.file).files]));
  const loose = schemas.filter((schema) => !reachable.has(schema.file));
  const lost = orphans.map((file) => ({ file }));
  return [
    ...selectModels({ models: loose, changes, imports }).map(
      ({ file }) => `${file} defines a schema, but no model file uses it, so it was not checked.`,
    ),
    ...selectModels({ models: lost, changes, imports }).map(
      ({ file }) => `${file} was not checked, because no package.json above it depends on mongoose.`,
    ),
  ];
}

// Models that no file registers any more. A deleted file whose models have no written
// name is listed in `deleted` instead.
function findGone({ changes, oldTree, newTree, projects, imports }) {
  const oldFiles = changes
    .filter((change) => change.status !== 'added')
    .map((change) => ({ file: change.from ?? change.path, isDeleted: change.status === 'deleted' }))
    .filter(({ file }) => isModelFile(oldTree, file));
  if (oldFiles.length === 0) return { gone: [], deleted: [] };
  const remaining = new Set(
    findModels(newTree, projects, { imports }).models.flatMap(({ file }) => modelNames(newTree.read(file))));
  const named = oldFiles.map(({ file, isDeleted }) => ({ file, isDeleted, names: modelNames(oldTree.read(file)) }));
  return {
    gone: named.flatMap(({ file, names }) => names.filter((name) => !remaining.has(name)).map((name) => ({ name, file }))),
    deleted: named.filter(({ isDeleted, names }) => isDeleted && names.length === 0).map(({ file }) => file),
  };
}

// Decides what to compare, without unpacking or installing anything.
function createPlan({ git, root, env }) {
  const { revision: base, reason } = git.resolveBase(env.CHAINGUARD_BASE_REVISION);
  if (!base) return { skipped: `${reason}.` };

  const newTree = createTree(root, git.files());
  const { projects, problems } = findProjects(newTree);
  const warnings = problems.map(({ file, reason: problem }) => `${file} was ignored, because ${problem}.`);
  if (projects.length === 0) return { skipped: 'no package.json depends on mongoose.', warnings };

  const changes = git.changesSince(base);
  const oldTree = createTree(root, git.filesAt(base), (file) => git.readAt(base, file));
  const { projects: oldProjects } = findProjects(oldTree);
  const chosen = selectedByUser(git, env[OVERRIDE]);
  const imports = createImports(newTree);
  const { models, schemas, orphans } = findModels(newTree, projects, { imports, selected: chosen });
  if (chosen && models.length === 0) throw new Error(`${OVERRIDE} matches no JavaScript or TypeScript file in a mongoose project`);

  const planned = projects.map((project) =>
    planProject({ project, projects, models, oldProjects, oldTree, newTree, changes, imports }));
  for (const { dir, found } of planned) {
    if (found > 0 || chosen) continue;
    const manifest = inDir(dir, 'package.json');
    warnings.push(`${manifest} depends on mongoose, but no model files were found. Set ${OVERRIDE} if they exist.`);
  }
  warnings.push(...uncovered({ schemas, orphans, models, changes, imports }));

  const { gone, deleted } = findGone({ changes, oldTree, newTree, projects, imports });
  // Models that left a file, and may have moved to another package.
  const departed = changes
    .map((change) => (change.status === 'deleted' ? change.path : change.from))
    .filter((file) => file && isModelFile(oldTree, file));
  return {
    base,
    departed,
    oldProjects,
    changes,
    newTree,
    warnings,
    gone,
    deleted,
    found: { projects: projects.length, models: models.length },
    projects: planned.filter((project) => project.models.length > 0),
  };
}

module.exports = { createPlan };
