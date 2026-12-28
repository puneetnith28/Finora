const { bsonOf } = require('./bson');
const { pathOf } = require('./fields');
const { showValue } = require('./text');

const VALIDATION_TIMEOUT_MS = 5_000;

function withTimeout(promise) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('a validator did not finish')), VALIDATION_TIMEOUT_MS);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

// `lines.0.state` and `lines.1.state` are the same field.
const isIndex = (step) => /^\d+$/.test(step);
const fieldOfProblem = ({ path }) => pathOf(path.split('.').map((step) => (isIndex(step) ? Number(step) : step)));
// The name of the field in describeFields().
const keyOfProblem = ({ path }) => path.split('.').map((step) => (isIndex(step) ? '0' : step)).join('.');

const NEEDS_DATABASE = /before initial connection|buffering timed out|does not open database connections/;

// The problems Mongoose finds in a document, or [] when it can be saved.
async function problemsWith(document) {
  try {
    await withTimeout(document.validate());
    return [];
  } catch (error) {
    if (error.name !== 'ValidationError') throw error;
    return Object.entries(error.errors)
      // A subdocument repeats the errors of its fields. Keep the fields only.
      .filter(([, detail]) => !detail.errors)
      .map(([path, { name, kind, message, reason, value }]) => ({
        path,
        kind: name === 'CastError' ? 'cast' : kind ?? 'invalid',
        message,
        value: showValue(value),
        needsDatabase: NEEDS_DATABASE.test(`${message} ${reason?.message ?? ''}`),
      }));
  }
}

// Loads each stored record as old code would, and validates it. save() runs the same
// validation on a loaded record, whichever field was edited.
async function checkModel(Model, { samples, ignored }) {
  if (Model.schema.options.validateBeforeSave === false) return { failures: [], unanswered: [], unvalidated: true };
  const bson = bsonOf(Model);
  const failures = [];
  const unanswered = new Set();
  for (const { label, bytes } of samples) {
    const problems = await problemsWith(Model.hydrate(bson.deserialize(bytes)));
    const relevant = problems.filter((problem) => !ignored.includes(fieldOfProblem(problem)));
    for (const { needsDatabase, ...problem } of relevant) {
      const field = fieldOfProblem(problem);
      if (needsDatabase) unanswered.add(field);
      else failures.push({ ...problem, field, key: keyOfProblem(problem), sample: label });
    }
  }
  return { failures, unanswered: [...unanswered] };
}

const hookSources = (schema) => (schema.s.hooks._pres.get('save') ?? []).map((hook) => String(hook.fn));

// The hooks a project runs before saving, without those Mongoose adds itself.
function saveHooksOf(Model) {
  const { base } = Model;
  const empty = new base.constructor().model('Empty', new base.Schema({}));
  const builtIn = new Set(hookSources(empty.schema));
  return hookSources(Model.schema).filter((source) => !builtIn.has(source));
}

module.exports = { checkModel, fieldOfProblem, problemsWith, saveHooksOf };
