// Builds the records that a model allows new code to write. Each record changes
// one field of a basic record, and only records the new model accepts are used.
const { bsonOf } = require('./bson');
const { fieldOfProblem, problemsWith } = require('./check');
const { fieldsOf, hasEmbeddedDiscriminators, keyOf } = require('./fields');
const { showValue } = require('./text');
const { candidatesFor, limitValues } = require('./values');

const MAX_SAMPLES = 400;
const MAX_COMPANIONS = 3;
const MAX_TEXT_IN_LABEL = 60;
const BASIC = { label: 'a basic record' };
const LEFT_OUT = Symbol('left out');
// How Mongoose prepares a document for the database.
const STORED_FORM = { transform: false, virtuals: false, getters: false, depopulate: true, versionKey: true, flattenMaps: false };

const isPlain = (value) => Object.getPrototypeOf(value ?? 0) === Object.prototype;

// Returns a copy of `target` with one value replaced or left out.
function withValue(target, [step, ...rest], value) {
  const copy = Array.isArray(target) ? [...target] : { ...target };
  if (rest.length > 0) {
    const inner = copy[step];
    const empty = typeof rest[0] === 'number' ? [] : {};
    copy[step] = withValue(Array.isArray(inner) || isPlain(inner) ? inner : empty, rest, value);
  } else if (value === LEFT_OUT) {
    if (Array.isArray(copy)) copy.splice(step, 1);
    else delete copy[step];
  } else {
    copy[step] = value;
  }
  return copy;
}

// The bytes that saving a document would write. Taken after validation, because
// hooks may still change the document while it is validated.
function storedBytes(Model, document) {
  const record = document.toObject({ ...STORED_FORM, minimize: Model.schema.options.minimize });
  return bsonOf(Model).serialize(record, { ignoreUndefined: true });
}

// The options for each field, best first, with "leave it out" as the last resort.
function optionsFor(field) {
  if (field.container) return [field.container === 'list' ? [] : {}, LEFT_OUT];
  return [...candidatesFor(field.type, field.rules), LEFT_OUT];
}

function assemble(fields, options, choice) {
  const leftOut = [];
  return fields.reduce((record, field) => {
    if (leftOut.some((path) => field.path.startsWith(`${path}.`))) return record;
    const value = options.get(field.path)[choice.get(field.path)];
    if (value === LEFT_OUT) leftOut.push(field.path);
    return value === LEFT_OUT ? record : withValue(record, field.at, value);
  }, {});
}

// Finds one record that the new model accepts by moving every rejected field to its
// next option. Fields with no accepted value at all are returned as `ignored`.
async function findBasicRecord(Model, fields) {
  const options = new Map(fields.map((field) => [field.path, optionsFor(field)]));
  const choice = new Map(fields.map(({ path }) => [path, 0]));
  const ignored = new Set();
  const rounds = Math.max(1, ...[...options.values()].map((list) => list.length)) + 1;
  for (let round = 0; round < rounds; round += 1) {
    const data = assemble(fields, options, choice);
    const problems = await problemsWith(new Model(data));
    const rejected = new Set(problems.map(fieldOfProblem).filter((path) => !ignored.has(path)));
    if (rejected.size === 0) break;
    for (const path of rejected) {
      const next = (choice.get(path) ?? 0) + 1;
      if (next < (options.get(path)?.length ?? 0)) {
        choice.set(path, next);
      } else {
        ignored.add(path);
        if (choice.has(path)) choice.set(path, 0);
      }
    }
  }
  const omitted = fields.map(({ path }) => path).filter((path) => options.get(path)[choice.get(path)] === LEFT_OUT);
  return { data: assemble(fields, options, choice), ignored: [...ignored], omitted };
}

function describeValue(path, value) {
  if (typeof value === 'string' && value.length > MAX_TEXT_IN_LABEL) return `${path} is ${value.length} characters long`;
  return `${path} = ${showValue(value)}`;
}

const isNewEnumValue = (value, old) => old !== undefined && !old.enum.includes(value);

const hasLostValidator = (rules, old) => old.custom.some((source) => !rules.custom.includes(source));

// Variations of one field, grouped by how likely they are to matter.
function variationsOf(field, old) {
  const { path, at, type, rules, item, managed, container } = field;
  const set = (value) => ({ path, at, value, label: describeValue(path, value) });
  const isLeaf = !container && !managed;
  // Without its old rules, a field may hold values that the limits do not reveal.
  const isRelaxed = old && (
    old.instance !== rules.instance ||
    old.match !== rules.match ||
    (old.enum.length > 0 && rules.enum.length === 0) ||
    hasLostValidator(rules, old));
  const values = isLeaf ? rules.enum : [];
  const canBeAbsent = !item && !managed;
  return [
    values.filter((value) => isNewEnumValue(value, old)).map((value) => ({ ...set(value), isNewValue: true })),
    isLeaf ? limitValues(type, rules, old).map(set) : [],
    isRelaxed && isLeaf ? candidatesFor(type, rules).map(set) : [],
    values.filter((value) => !isNewEnumValue(value, old)).map(set),
    canBeAbsent ? [{ path, at, value: LEFT_OUT, label: `${path} is missing` }] : [],
    container === 'list' ? [{ path, at, value: [], label: `${path} is empty` }] : [],
    canBeAbsent ? [{ path, at, value: null, label: `${path} is null` }] : [],
    item ? [{ path, at, value: null, label: `${path} contains null` }] : [],
  ];
}

function planVariations(fields, oldFields) {
  const perField = fields.map((field) => variationsOf(field, oldFields[keyOf(field)] ?? oldFields[field.path]));
  const groups = perField[0]?.length ?? 0;
  const ordered = Array.from({ length: groups }, (_, group) => perField.flatMap((variations) => variations[group])).flat();
  const seen = new Set();
  return ordered.filter(({ label }) => !seen.has(label) && seen.add(label));
}

// A new value may only be allowed without some other field. Returns the document
// that the new model accepts, or undefined if there is none.
async function accepted(Model, data, variation, fields, ignored) {
  let record = variation.at ? withValue(data, variation.at, variation.value) : data;
  for (let attempt = 0; attempt <= MAX_COMPANIONS; attempt += 1) {
    const document = new Model(record);
    const problems = await problemsWith(document);
    const rejected = [...new Set(problems.map(fieldOfProblem))].filter((path) => !ignored.includes(path));
    if (rejected.length === 0) return document;
    if (!variation.isNewValue || rejected.includes(variation.path)) return undefined;
    const companions = fields.filter(({ path }) => rejected.includes(path));
    record = companions.reduce((current, { at }) => withValue(current, at, LEFT_OUT), record);
  }
  return undefined;
}

// Whether the new model accepts this value on a record that is already stored.
async function canRead(Model, data, { at, value }) {
  const stored = new Model(data).toObject(STORED_FORM);
  return (await problemsWith(Model.hydrate(withValue(stored, at, value)))).length === 0;
}

// `oldFields` comes from describeFields() of the old model, if there is one.
async function samplesFor(Model, oldFields = {}) {
  const name = Model.modelName;
  const fields = fieldsOf(Model.schema);
  const { data, ignored, omitted } = await findBasicRecord(Model, fields);
  const variations = planVariations(fields.filter(({ path }) => !ignored.includes(path)), oldFields);

  const samples = [];
  const untried = [];
  const readOnly = [];
  for (const variation of [BASIC, ...variations.slice(0, MAX_SAMPLES)]) {
    const document = await accepted(Model, data, variation, fields, ignored);
    if (document) samples.push({ label: variation.label, bytes: storedBytes(Model, document) });
    else if (variation.isNewValue && await canRead(Model, data, variation)) readOnly.push(variation.label);
    else if (variation.isNewValue) untried.push(variation.label);
  }
  if (samples.length === 0) throw new Error('the new model accepts none of the sample records');

  const warnings = untried.map((label) => `${name}: ${label} was not checked, because the new model rejects it in every sample record.`);
  warnings.push(...[...new Set([...ignored, ...omitted])].map(
    (path) => `${name}.${path} was not checked, because no sample value passes its validation.`,
  ));
  for (const field of fields) {
    const old = oldFields[keyOf(field)];
    if (old && hasLostValidator(field.rules, old)) {
      warnings.push(`${name}.${field.path} has a custom validator in the old code that the new code changed. Only some values were tried.`);
    }
  }
  for (const { path } of fields.filter((field) => field.truncated)) {
    warnings.push(`${name}.${path} is nested too deeply, so the fields inside it were not checked.`);
  }
  for (const { path } of fields.filter(hasEmbeddedDiscriminators)) {
    warnings.push(`${name}.${path} uses embedded discriminators, whose own fields were not checked.`);
  }
  if (variations.length > MAX_SAMPLES) {
    warnings.push(`${name} has many possible records, so only ${MAX_SAMPLES} of ${variations.length} variations were tried.`);
  }
  const notes = readOnly.map((label) => `${name} can read ${label} but refuses to write it, so old code never meets it. This is a safe first release.`);
  return { samples, ignored, warnings, notes };
}

module.exports = { MAX_SAMPLES, samplesFor };
