const path = require('node:path');
const { dependenciesOf } = require('./packages');
const { ancestors, inDir } = require('./tree');
const { stripComments } = require('./source');

const CODE_FILE = /\.(?:[cm]?js|[cm]?ts)$/;
const IGNORED_DIR = /(?:^|\/)(?:node_modules|\.[^/]+|__tests__|__mocks__)\//;
// These names are also used for ordinary folders, such as insurance `coverage`, so
// they only count at the top of a package.
const TOP_LEVEL_DIR = /^(?:dist|build|out|coverage|tests?|e2e)$/;
const IGNORED_FILE = /\.(?:test|spec|d|min)\.[cm]?[jt]s$/;

// model('Order', schema), model<Order>("Order", schema), Order.discriminator(...)
// but not a lookup such as model('Order').
const REGISTERS_MODEL = /\b(?:model|discriminator)\s*(?:<[^()]*>)?\s*\(\s*[^\s,(){}][^,(){}]*,/;
const BUILDS_SCHEMA = /\bnew\s+(?:[\w$]+\.)*Schema\s*(?:<[^()]*>)?\s*\(|\bmongoose\.Schema\s*\(/;

function isIgnored(tree, file) {
  if (IGNORED_DIR.test(file) || IGNORED_FILE.test(file)) return true;
  return ancestors(file).some((dir) =>
    TOP_LEVEL_DIR.test(path.posix.basename(dir)) && isPackageRoot(tree, path.posix.dirname(dir)));
}

const isPackageRoot = (tree, dir) => dir === '.' || tree.has(inDir(dir, 'package.json'));

// A file that registers models for others, under a name that they pass in:
// (name, fields) => mongoose.model(name, new Schema(fields))
function isFactory(source) {
  const code = stripComments(source);
  const names = [...code.matchAll(new RegExp(REGISTERS_MODEL, 'g'))].map(([call]) => call.match(/\(\s*([^,]*?)\s*,$/)[1]);
  return names.length > 0 && names.every((name) => {
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return false;
    const word = name.replaceAll('$', '\\$');
    const isDeclared = new RegExp(`\\b(?:const|let|var)\\s+${word}\\b|\\bimport\\b[^;]*\\b${word}\\b|\\{[^}]*\\b${word}\\b[^}]*\\}\\s*=`).test(code);
    return !isDeclared;
  });
}

function kindOf(source) {
  const code = stripComments(source);
  if (REGISTERS_MODEL.test(code)) return 'model';
  return BUILDS_SCHEMA.test(code) && code.includes('mongoose') ? 'schema' : undefined;
}

function mongooseRange(manifest) {
  return Object.values(dependenciesOf(manifest)).map(({ mongoose }) => mongoose).find((range) => typeof range === 'string');
}

const isModelFile = (tree, file) => CODE_FILE.test(file) && !isIgnored(tree, file) && kindOf(tree.read(file)) === 'model';

// Every package.json that depends on mongoose is a project.
function findProjects(tree) {
  const projects = [];
  const problems = [];
  for (const file of tree.files) {
    if (path.posix.basename(file) !== 'package.json' || isIgnored(tree, file)) continue;
    try {
      const range = mongooseRange(JSON.parse(tree.read(file)));
      if (range) projects.push({ dir: path.posix.dirname(file), range });
    } catch (error) {
      problems.push({ file, reason: `it is not valid JSON (${error.message})` });
    }
  }
  return { projects, problems };
}

const factoriesUsedBy = (tree, imports, file) =>
  (imports?.importedBy(file) ?? []).filter((name) => CODE_FILE.test(name) && isFactory(tree.read(name)));

const usesFactory = (tree, imports, file) => factoriesUsedBy(tree, imports, file).length > 0;

// The files that call a factory register the models, not the factory itself.
function withoutUsedFactories(tree, imports, models) {
  const used = new Set(models.flatMap(({ file }) => factoriesUsedBy(tree, imports, file)));
  return models.filter(({ file }) => !used.has(file));
}

// With `selected`, only those files are considered and nothing is ignored.
function findModels(tree, projects, { imports, selected } = {}) {
  const projectDirs = new Set(projects.map((project) => project.dir));
  const found = { models: [], schemas: [], orphans: [] };
  for (const file of selected ?? tree.files.filter((name) => !isIgnored(tree, name))) {
    if (!CODE_FILE.test(file)) continue;
    const kind = kindOf(tree.read(file) ?? '') ?? (selected || usesFactory(tree, imports, file) ? 'model' : undefined);
    if (!kind) continue;
    const project = ancestors(file).find((dir) => projectDirs.has(dir));
    if (project !== undefined) {
      found[kind === 'model' ? 'models' : 'schemas'].push({ file, project });
    } else if ((tree.read(file) ?? '').includes('mongoose')) {
      found.orphans.push(file);
    }
  }
  return { ...found, models: withoutUsedFactories(tree, imports, found.models) };
}

// The names of the models that a file registers, where they are written out.
const MODEL_NAME = /\b(?:model|discriminator)\s*(?:<[^()]*>)?\s*\(\s*(['"`])([^'"`$\n]+)\1\s*,/g;
const modelNames = (source) => [...stripComments(source ?? '').matchAll(MODEL_NAME)].map((match) => match[2]);

const registersModel = (source) => REGISTERS_MODEL.test(source);

module.exports = { findModels, findProjects, isModelFile, modelNames, registersModel };
