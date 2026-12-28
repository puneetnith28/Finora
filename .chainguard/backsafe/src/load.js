// Loads model files inside a side process, one at a time.
const fs = require('node:fs');
const { createRequire, registerHooks } = require('node:module');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { rememberBson } = require('./bson');
const { modelNames, registersModel } = require('./discover');

const TOOL_DIR = path.join(__dirname, '..');
const NOT_FOUND = ['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'];
const SOURCE = /\.tsx?(?:\?|$)/;
const ENV_READ = /process\.env(?:\.([A-Za-z_]\w*)|\[\s*['"]([A-Za-z_]\w*)['"]\s*\])/g;

// Files are named with forward slashes everywhere, as Git does.
const relativeTo = (root, file) => path.relative(root, file).split(path.sep).join('/');

const readSource = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const settingsHint = (unset) =>
  ' If it needs a setting of the application, add a placeholder to the vars of the check, never a real secret.' +
  (unset.length > 0 ? ` Not set: ${unset.join(', ')}.` : '');

function packageDirOf(file) {
  const dir = path.dirname(file);
  return fs.existsSync(path.join(dir, 'package.json')) || dir === path.dirname(dir) ? dir : packageDirOf(dir);
}

// Loads a package of the monorepo from its source when its build output is missing.
// `unbuilt` gives the source file for each such import.
function useSources(root, unbuilt) {
  if (Object.keys(unbuilt).length === 0 || !registerHooks) return;
  const sources = new Map(Object.entries(unbuilt).map(([specifier, file]) => [specifier, path.join(root, file)]));
  const packages = [...new Set([...sources.values()].map(packageDirOf))].map((dir) => `${pathToFileURL(dir).href}/`);

  function sourceOf(specifier, { parentURL }) {
    if (!specifier.startsWith('.') || !parentURL?.startsWith('file:')) return sources.get(specifier);
    const target = path.resolve(path.dirname(fileURLToPath(parentURL)), specifier);
    return sources.get(`./${relativeTo(root, target)}`);
  }

  function locate(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const source = NOT_FOUND.includes(error?.code) ? sourceOf(specifier, context) : undefined;
      if (!source) throw error;
      return { url: pathToFileURL(source).href, shortCircuit: true };
    }
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const found = locate(specifier, context, nextResolve);
      // Read as CommonJS, TypeScript would lose some of the names it exports.
      const isSource = SOURCE.test(found.url) && !found.url.includes('/node_modules/') &&
        packages.some((dir) => found.url.startsWith(dir));
      return isSource && context.conditions.includes('import') ? { ...found, format: 'module' } : found;
    },
  });
}

// The exported functions that create a model when they are given mongoose, such as
// (mongoose) => mongoose.model('Order', schema).
function modelCreators(exported) {
  const values = [exported, exported.default].flatMap((value) => [value, ...Object.values(value ?? {})]);
  return [...new Set(values)].filter((value) =>
    typeof value === 'function' && value.length === 1 && !value.modelName && registersModel(String(value)));
}

// Deep enough to see past Mongoose and the module loader.
Error.stackTraceLimit = 50;

function createLoader({ root, onProgress }) {
  const instances = new Set();
  const connectionAttempts = [];
  const registeredBy = new Map();
  const entryFiles = new Set();
  const loaded = [];
  const failed = [];

  // The project files that are running, innermost first, taken from a stack trace.
  function callerFiles() {
    const frames = new Error().stack.match(/(?:file:\/\/|\/|[A-Za-z]:\\)[^\n]*?(?=:\d+:\d+\)?$)/gm) ?? [];
    const files = frames.map((frame) => (frame.startsWith('file://') ? fileURLToPath(frame) : frame).split('?')[0]);
    return files
      .filter((file) => file.startsWith(root + path.sep) && !file.includes('node_modules') && !file.startsWith(TOOL_DIR))
      .map((file) => relativeTo(root, file));
  }

  // A function in another file may do the registering. The model belongs to its caller,
  // unless a file that the caller only imports defines it by name.
  function registeringFile(name) {
    const files = callerFiles();
    const entry = files.find((file) => entryFiles.has(file));
    if (!entry) return files[0];
    const namesIn = (file) => modelNames(readSource(path.join(root, file)));
    const own = namesIn(entry);
    if (own.length === 0 || own.includes(name)) return entry;
    return files.find((file) => namesIn(file).includes(name)) ?? entry;
  }

  // Notes which file registers each model, whether it runs directly or is imported.
  function recordRegistrations(owner, method) {
    const original = owner[method];
    owner[method] = function register(...args) {
      const before = new Set(models().keys());
      const model = original.apply(this, args);
      for (const name of models().keys()) if (!before.has(name)) registeredBy.set(name, registeringFile(name));
      return model;
    };
  }

  // Models must load without a database. BackSafe never lets them open a connection.
  function prepare(mongoose) {
    recordRegistrations(mongoose, 'model');
    recordRegistrations(mongoose.Connection.prototype, 'model');
    recordRegistrations(mongoose.Model, 'discriminator');
    mongoose.set('autoCreate', false);
    mongoose.set('autoIndex', false);
    mongoose.set('bufferCommands', false);
    mongoose.Connection.prototype.openUri = function openUri() {
      connectionAttempts.push(callerFiles()[0]);
      const refused = Promise.reject(new Error('BackSafe does not open database connections'));
      refused.catch(() => {});
      return refused;
    };
  }

  function useMongooseOf(file) {
    const projectRequire = createRequire(file);
    const mongoose = projectRequire('mongoose');
    if (instances.has(mongoose)) return mongoose;
    instances.add(mongoose);
    rememberBson(mongoose, projectRequire.resolve('mongoose'));
    prepare(mongoose);
    return mongoose;
  }

  // Two connections may each have a model of the same name.
  function freeName(all, name) {
    let number = 1;
    let free = name;
    while (all.has(free)) free = `${name} (connection ${(number += 1)})`;
    return free;
  }

  function models() {
    const all = new Map();
    for (const mongoose of instances) {
      for (const connection of mongoose.connections) {
        for (const [name, model] of Object.entries(connection.models)) all.set(freeName(all, name), model);
      }
    }
    return all;
  }

  // Names only. Values never leave this process.
  function unsetVariables(imports) {
    const sources = imports.map((file) => readSource(path.join(root, file)));
    const names = sources.flatMap((source) => [...source.matchAll(ENV_READ)].map((match) => match[1] ?? match[2]));
    return [...new Set(names)].filter((name) => name !== 'NODE_ENV' && process.env[name] === undefined);
  }

  function explain(error, imports) {
    const message = String(error?.message ?? error).split('\nRequire stack:')[0].replaceAll(root + path.sep, '');
    const unset = unsetVariables(imports);
    const isMissingCode = NOT_FOUND.includes(error?.code) || error instanceof SyntaxError;
    const hint = isMissingCode ? '' : settingsHint(unset);
    const end = hint && !/[.!?]$/.test(message) ? '.' : '';
    return `${error?.name && error.name !== 'Error' ? `${error.name}: ` : ''}${message}${end}${hint}`;
  }

  async function reasonNotLoaded({ file, imports }) {
    const connecting = imports.find((name) => connectionAttempts.includes(name));
    if (connecting) return `${connecting} connects to a database while it is loaded`;
    const attemptsBefore = connectionAttempts.length;
    try {
      const mongoose = useMongooseOf(path.join(root, file));
      const exported = await import(pathToFileURL(path.join(root, file)).href);
      if (![...registeredBy.values()].includes(file)) {
        for (const create of modelCreators(exported)) await create(mongoose);
      }
    } catch (error) {
      if (connectionAttempts.length === attemptsBefore) return explain(error, imports);
    }
    if (connectionAttempts.length === attemptsBefore) return undefined;
    return `${connectionAttempts.at(-1) ?? file} connects to a database while it is loaded`;
  }

  async function loadFile(entry) {
    await onProgress(entry.file);
    const reason = await reasonNotLoaded(entry);
    if (reason) failed.push({ file: entry.file, reason });
    else loaded.push(entry.file);
  }

  async function load(entries, unbuilt) {
    useSources(root, unbuilt);
    for (const { file } of entries) entryFiles.add(file);
    for (const entry of entries) await loadFile(entry);
    const registering = new Set(registeredBy.values());
    for (const file of loaded.filter((name) => !registering.has(name))) {
      failed.push({ file, reason: 'it registers no model when it is loaded' });
    }
  }

  // Models registered by a file that failed may be incomplete, so they are left out.
  function usableModels() {
    const failedFiles = new Set(failed.map(({ file }) => file));
    return [...models()]
      .map(([name, model]) => ({ name, model, file: registeredBy.get(name) }))
      .filter(({ file }) => !failedFiles.has(file))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  return { failed, load, usableModels };
}

module.exports = { createLoader };
