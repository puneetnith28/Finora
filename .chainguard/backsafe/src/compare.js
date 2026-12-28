const path = require('node:path');
const { findModels, modelNames } = require('./discover');
const { extractBase, removeWorkDir } = require('./extract');
const { createImports } = require('./imports');
const { ensureInstalled, hasOtherDependencies, installProject, linkDependencies } = require('./install');
const { locateField } = require('./locate');
const { nodeVersionNote } = require('./node-version');
const { openSide } = require('./side-process');
const { newlyRequiredFields, removedFields } = require('./structure');
const { folderName } = require('./text');
const { createTree } = require('./tree');
const { installLoader, loaderFor, needsLoader } = require('./typescript');

const WORK_DIR = '.backsafe-tmp';
const DEFAULT_TIMEOUT_MS = 60_000;

const emptyComparison = () => ({ findings: [], checked: [], isNew: [], skipped: [], warnings: [], notes: [], matched: [] });

const cleanUp = (root) => removeWorkDir(path.join(root, WORK_DIR));

// The models of the old code: the same files first, then the others, in case a
// model moved to another file.
function oldEntries(project, { oldTree, changes, departed }) {
  const imports = createImports(oldTree);
  const renamedFrom = new Map(changes.filter((change) => change.from).map((change) => [change.path, change.from]));
  const all = findModels(oldTree, [project.oldProject], { imports }).models.map(({ file }) => file);
  const same = project.models.map(({ file }) => renamedFrom.get(file) ?? file).filter((file) => oldTree.has(file));
  const elsewhere = departed.filter((file) => !all.includes(file));
  const withImports = (file) => ({ file, imports: [...imports.closureOf(file).files] });
  return {
    imports,
    first: [...new Set(same)].map(withImports),
    others: [...all, ...elsewhere].filter((file) => !same.includes(file)).map(withImports),
  };
}

async function loadOld(options, entries, wanted) {
  if (entries.first.length > 0) {
    const loaded = await openSide(options, entries.first);
    const names = new Set(loaded.models.map((model) => model.name));
    if (wanted.every(({ name }) => names.has(name)) || entries.others.length === 0) return loaded;
    await loaded.side?.stop();
  }
  return openSide(options, [...entries.first, ...entries.others]);
}

// Many samples can fail for the same reason. They become one finding that lists the values.
function groupFailures(failures) {
  const groups = new Map();
  for (const { field, key, kind, value, message } of failures) {
    const id = JSON.stringify([field, kind]);
    const group = groups.get(id) ?? { field, key, kind, message, values: [] };
    groups.set(id, group.values.includes(value) ? group : { ...group, values: [...group.values, value] });
  }
  return [...groups.values()];
}

function findingsFor({ name, file, imports }, failures, { before, after, newTree, changes }) {
  const groups = groupFailures(failures);
  return groups.map((group) => ({
    ...group,
    sameField: groups.filter(({ key }) => key === group.key),
    model: name,
    ...locateField({ tree: newTree, file, imports, changes, field: before[group.key]?.own ?? group.field }),
    old: before[group.key],
    current: after[group.key],
  }));
}

// The model that old code uses for these records. It reads a discriminator it does
// not know as its base model.
function findOldModel({ name, base, collection }, old) {
  const has = (wanted) => old.models.some((model) => model.name === wanted);
  if (has(name)) return { oldName: name };
  if (base && has(base)) {
    return {
      oldName: base,
      warning: `${name} is a new kind of ${base}. Old code does not know it, and treats its records as a plain ${base}.`,
    };
  }
  // A renamed model still shares its records through the collection.
  const sameRecords = old.models.find((model) => model.collection === collection && !model.base);
  if (!sameRecords) return {};
  return {
    oldName: sameRecords.name,
    warning: `${name} uses the collection ${collection}, which old code knows as ${sameRecords.name}.`,
  };
}

const oldNotLoaded = (name, { file, reason }) =>
  ({ skipped: [{ name, reason: `the old version of ${file} could not be loaded: ${reason}` }] });

async function compareModel(model, newSide, old, { newTree, oldTree, changes }) {
  const { name } = model;
  const { oldName, warning } = findOldModel(model, old);
  if (!oldName) return old.failed.length > 0 ? oldNotLoaded(name, old.failed[0]) : { isNew: [name] };
  // Old code did know this model, so its base or its collection must not stand in for it.
  const own = oldName !== name && old.failed.find(({ file }) => modelNames(oldTree.read(file)).includes(name));
  if (own) return oldNotLoaded(name, own);
  const warnings = warning ? [warning] : [];
  try {
    const before = await old.side.request('describe', { name: oldName });
    const after = await newSide.request('describe', { name });
    if (before.saveHooks.some((source) => !after.saveHooks.includes(source))) {
      warnings.push(`${name} runs a hook before saving in the old code that the new code changed. Hooks are not run.`);
    }
    const generated = await newSide.request('sample', { name, oldFields: before.fields });
    warnings.push(...generated.warnings);
    const { samples, ignored, notes } = generated;
    const { failures, unanswered, unvalidated } = await old.side.request('check', { name: oldName, samples, ignored });
    warnings.push(...unanswered.map((field) => `${name}.${field} was not checked, because its old validator needs a database.`));
    if (unvalidated) warnings.push(`${oldName} turns off validateBeforeSave, so old code saves any record.`);
    const findings = findingsFor(model, failures, { before: before.fields, after: after.fields, newTree, changes });
    // An unknown kind of a model is compared with its base, whose fields differ anyway.
    if (oldName !== model.base) {
      const failed = new Set(findings.map((finding) => finding.key));
      const lost = Object.fromEntries(Object.entries(before.fields).filter(([key]) => !failed.has(key)));
      warnings.push(...removedFields(name, lost, after.fields), ...newlyRequiredFields(name, before.fields, after.fields));
    }
    return { checked: [name], matched: [oldName], findings, warnings, notes };
  } catch (error) {
    return { skipped: [{ name, reason: error.message }], warnings };
  }
}

function combine(parts) {
  const total = emptyComparison();
  for (const key of Object.keys(total)) total[key] = parts.flatMap((part) => part[key] ?? []);
  return total;
}

async function compareProject(project, context) {
  const { root, oldRoot, newTree, oldTree, timeout } = context;
  const newImports = createImports(newTree);
  const entries = oldEntries(project, context);
  const usesLoader =
    needsLoader(project, newImports) || needsLoader({ models: [...entries.first, ...entries.others] }, entries.imports);
  if (usesLoader) installLoader();
  const optionsFor = (sideRoot, tree, projectDir, models, imports) => ({
    root: sideRoot,
    projectDir,
    timeout,
    unbuilt: imports.unbuiltIn(new Set(models.flatMap((model) => model.imports))),
    loader: usesLoader ? loaderFor({ tree, root: sideRoot, file: models[0]?.file }) : undefined,
  });

  const sides = [];
  try {
    const current = await openSide(optionsFor(root, newTree, project.dir, project.models, newImports), project.models);
    sides.push(current.side);
    const skipped = current.failed.map(({ file, reason }) => ({ name: file, reason }));
    // Models that were only loaded because an affected model needs them did not change.
    const affected = current.models.filter(
      ({ file }) => file === undefined || project.models.some((model) => model.file === file),
    );
    if (affected.length === 0) {
      const silent = project.models.map(({ file }) => ({ name: file, reason: 'it registers no model when it is loaded' }));
      return { ...emptyComparison(), skipped: skipped.length > 0 ? skipped : silent };
    }
    const oldOptions = optionsFor(oldRoot, oldTree, project.oldProject.dir, [...entries.first, ...entries.others], entries.imports);
    const old = await loadOld(oldOptions, entries, affected);
    sides.push(old.side);

    const parts = [];
    for (const model of affected) {
      const imports = project.models.find(({ file }) => file === model.file)?.imports ?? [];
      parts.push(await compareModel({ ...model, imports }, current.side, old, context));
    }
    return combine([{ skipped }, ...parts]);
  } finally {
    await Promise.all(sides.map((side) => side?.stop()));
  }
}

// A problem with one project is reported for its models and does not stop the others.
async function attempt(project, action) {
  try {
    return await action();
  } catch (error) {
    return {
      ...emptyComparison(),
      skipped: project.models.map(({ file }) => ({ name: file, reason: error.message })),
      failed: true,
    };
  }
}

const upgradeNote = ({ dir, versions }) =>
  `${folderName(dir)} moves from mongoose ${versions.old} to ${versions.new}. Each version was used for its own side.`;

// Installs what each side of a project needs, before anything is linked.
function prepareProject(project, { root, oldRoot, newTree, oldTree }) {
  const { oldProject } = project;
  const { note } = ensureInstalled({ tree: newTree, root, project });
  const notes = note ? [note] : [];
  if (!hasOtherDependencies({ oldTree, newTree, oldProject, project })) return { notes };
  const { dir } = installProject({ tree: oldTree, root: oldRoot, project: oldProject });
  return { notes: project.upgraded ? [...notes, upgradeNote(project)] : notes, separate: dir };
}

async function compareAll(plan, { git, root, env }) {
  const workDir = path.join(root, WORK_DIR);
  const oldRoot = extractBase(git, plan.base, workDir);
  const oldTree = createTree(oldRoot, git.filesAt(plan.base));
  const timeout = Number(env.BACKSAFE_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const context = { root, oldRoot, oldTree, newTree: plan.newTree, changes: plan.changes, departed: plan.departed, timeout };

  const known = plan.projects.filter((project) => project.oldProject);
  const results = plan.projects
    .filter((project) => !project.oldProject)
    .map(({ dir }) => ({ ...emptyComparison(), notes: [`${folderName(dir)} did not use mongoose before, so there is no old code to check.`] }));

  const prepared = new Map();
  for (const project of known) prepared.set(project, await attempt(project, () => prepareProject(project, context)));
  const separate = [...prepared.values()].map((state) => state.separate).filter(Boolean);
  linkDependencies({ ...context, projects: known, separate });

  for (const project of known) {
    const state = prepared.get(project);
    const comparison = state.failed ? state : await attempt(project, () => compareProject(project, context));
    // Also shown when nothing could be installed or loaded, because it may be the cause.
    const nodeNote = nodeVersionNote(plan.newTree, project.dir);
    const notes = [...(state.failed ? [] : state.notes), ...(nodeNote ? [nodeNote] : [])];
    results.push(combine([comparison, { notes }]));
  }
  return combine(results);
}

// Compares every planned project and always removes the temporary files.
async function compare(plan, options) {
  const { root } = options;
  const stop = (signal) => {
    cleanUp(root);
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    return await compareAll(plan, options);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    cleanUp(root);
  }
}

module.exports = { cleanUp, compare, emptyComparison };
