// Reads the fields of a Mongoose schema. Mongoose versions store some details
// in different places, and this file is the only one that needs to know.

const MAX_DEPTH = 5;
const MAP_KEY = 'sample';

const itemOf = (type) => type.embeddedSchemaType ?? type.caster;
const mapValueOf = (type) => type.$__schemaType;

// Mongoose 5 and 6 write ObjectID where later versions write ObjectId.
const instanceOf = ({ instance }) => (instance === 'ObjectID' ? 'ObjectId' : instance);

const pathOf = (at) => at.filter((step) => typeof step === 'string').join('.');

// Options may be written as a value, as [value, message] or as { value, message }.
function limitOf(option) {
  const value = Array.isArray(option) ? option[0] : option?.value ?? option;
  return typeof value === 'number' || value instanceof Date || typeof value === 'string' ? value : undefined;
}

function enumOf(type, list) {
  const option = type.enumValues?.length > 0 ? type.enumValues : type.options?.enum ?? list?.options?.enum;
  const values = Array.isArray(option) ? option : option?.values ?? option ?? [];
  return (Array.isArray(values) ? values : Object.values(values)).filter((value) => value !== undefined);
}

// `required: [condition, message]` and `required: { isRequired: condition }` are also allowed.
function isAlwaysRequired(type) {
  const option = type.options?.required;
  const isConditional = [option, option?.[0], option?.isRequired].some((value) => typeof value === 'function');
  return Boolean(type.isRequired) && !isConditional;
}

function rulesOf(type, list) {
  const { min, max, minlength, minLength, maxlength, maxLength, match } = type.options ?? {};
  const pattern = Array.isArray(match) ? match[0] : match;
  return {
    instance: instanceOf(type),
    enum: enumOf(type, list),
    // Written as { type: [String], enum: [...] }, so the options belong to the list.
    isBesideList: list?.options?.enum !== undefined,
    min: limitOf(min),
    max: limitOf(max),
    minlength: limitOf(minlength ?? minLength),
    maxlength: limitOf(maxlength ?? maxLength),
    match: pattern && String(pattern),
    custom: customValidatorsOf(type),
    required: isAlwaysRequired(type),
    hasDefault: type.defaultValue !== undefined,
  };
}

const customValidatorsOf = (type) =>
  (type.validators ?? []).filter((entry) => entry.type === 'user defined').map((entry) => String(entry.validator));

// Fields that Mongoose fills itself, so new code never leaves them out.
function managedFields(schema) {
  const { createdAt, updatedAt } = schema.$timestamps ?? {};
  return new Set(['_id', createdAt, updatedAt].filter((name) => typeof name === 'string'));
}

// Expands one field into itself and everything inside it. `at` lists the steps to
// reach it, with 0 for the item of an array, and `own` is its name in the schema that
// defines it. An `item` cannot be left out alone.
function expand(type, { at, own, depth, parents, list, item = false, managed = false }) {
  // A schema that contains itself was already covered one level up.
  const repeats = type.schema && parents.filter((schema) => schema === type.schema).length > 1;
  const isTooDeep = depth >= MAX_DEPTH;
  const isExpanded = !isTooDeep && !repeats;
  const isContainer = type.instance === 'Array' || type.instance === 'Map' || Boolean(type.schema);
  const field = {
    at, own, path: pathOf(at), type, rules: rulesOf(type, list), item, managed, truncated: isContainer && isTooDeep && !repeats,
  };
  if (type.instance === 'Array') {
    const inside = [...at, 0];
    const content = type.schema
      ? () => walk(type.schema, inside, depth + 1, parents)
      : () => expand(itemOf(type), { at: inside, own, depth: depth + 1, parents, list: type, item: true });
    return [{ ...field, container: 'list' }, ...(isExpanded ? content() : [])];
  }
  if (type.instance === 'Map') {
    const value = mapValueOf(type);
    const inside = [...at, MAP_KEY];
    const content = () => (value ? expand(value, { at: inside, own, depth: depth + 1, parents, item: true }) : []);
    return [{ ...field, container: 'object' }, ...(isExpanded ? content() : [])];
  }
  if (type.schema) {
    return [{ ...field, container: 'object' }, ...(isExpanded ? walk(type.schema, at, depth + 1, parents) : [])];
  }
  return [field];
}

function walk(schema, prefix, depth, parents) {
  const { versionKey, discriminatorKey } = schema.options;
  const managed = managedFields(schema);
  const fields = [];
  schema.eachPath((name, type) => {
    // `$*` describes the values of a Map, which are reached through the Map.
    if (name === versionKey || name === discriminatorKey || name.includes('$*')) return;
    fields.push(...expand(type, { at: [...prefix, ...name.split('.')], own: name, depth, parents: [...parents, schema], managed: managed.has(name) }));
  });
  return fields;
}

const fieldsOf = (schema) => walk(schema, [], 0, []);

// A list and its items share a path, but have rules of their own.
const keyOf = ({ at }) => at.join('.');

// What old code expects of each field, in a form that can be sent to the new side.
const describeFields = (schema) => Object.fromEntries(
  fieldsOf(schema).map((field) => [keyOf(field), { ...field.rules, own: field.own, managed: field.managed }]),
);

const hasEmbeddedDiscriminators = ({ type }) => Object.keys(type.schema?.discriminators ?? {}).length > 0;

module.exports = { describeFields, fieldsOf, hasEmbeddedDiscriminators, instanceOf, keyOf, pathOf };
