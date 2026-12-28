// One side of the comparison, in its own process, so that the old and the new
// version of a model never share a registry. The parent sends requests and gets
// one answer for each. Anything the models print is ignored.
const fs = require('node:fs');
const { checkModel, saveHooksOf } = require('./check');
const { describeFields } = require('./fields');
const { createLoader } = require('./load');
const { samplesFor } = require('./samples');

const root = fs.realpathSync(process.argv[2]);
const exit = process.exit.bind(process);
const answer = process.send.bind(process);
// Handed over before any model is loaded. BackSafe ignores messages without it.
let key;
const send = (message) => new Promise((resolve) => answer({ ...message, key }, resolve));

const loader = createLoader({ root, onProgress: (file) => send({ loading: file }) });
const modelNamed = (name) => loader.usableModels().find((model) => model.name === name).model;

const summary = () => ({
  failed: loader.failed,
  models: loader.usableModels().map(({ name, file, model }) => ({
    name, file, base: model.baseModelName, collection: model.collection.collectionName,
  })),
});

const requests = {
  async load({ entries, unbuilt }) {
    await loader.load(entries, unbuilt);
    return summary();
  },
  describe({ name }) {
    const model = modelNamed(name);
    return { fields: describeFields(model.schema), saveHooks: saveHooksOf(model) };
  },
  sample: ({ name, oldFields }) => samplesFor(modelNamed(name), oldFields),
  check: ({ name, samples, ignored }) => checkModel(modelNamed(name), { samples, ignored }),
};

// A model must not end the process before BackSafe has its answer.
process.exit = (code) => {
  throw new Error(`process.exit(${code ?? ''}) was called`);
};
// Errors in timers and forgotten promises of the project do not affect validation.
process.on('uncaughtException', () => {});
process.on('unhandledRejection', () => {});
process.on('disconnect', () => exit(0));

async function respond({ id, type, payload }) {
  try {
    await send({ id, result: await requests[type](payload) });
  } catch (error) {
    await send({ id, error: String(error?.message ?? error) });
  }
}

process.once('message', (first) => {
  key = first.key;
  process.on('message', respond);
});
