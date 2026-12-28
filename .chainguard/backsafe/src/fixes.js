// How to fix each kind of problem. The two releases keep a rollback possible because
// the first one can read the new records but does not write them. BackSafe confirms
// this by running the models, so there is nothing to switch off.
const { codeLine } = require('./text');

const MAX_SNIPPET_LENGTH = 320;
const quote = (value) => JSON.stringify(value);

const dateOrNumber = ({ instance }, limit) => (instance === 'Date' ? `new Date(${quote(limit)})` : String(limit));

// The old rule as an expression, by the kind of problem that Mongoose reports.
const OLD_RULES = {
  enum: (old) => `[${old.enum.map(quote).join(', ')}].includes(value)`,
  regexp: (old) => `${old.match}.test(value)`,
  min: (old) => `value >= ${dateOrNumber(old, old.min)}`,
  max: (old) => `value <= ${dateOrNumber(old, old.max)}`,
  minlength: (old) => `value.length >= ${old.minlength}`,
  maxlength: (old) => `value.length <= ${old.maxlength}`,
};

// `this` is the document in save(), but not in updateOne() with runValidators, where
// every value that is validated is being written.
const isBeingWritten = (own) => `this?.isNew || this?.isModified?.(${quote(own)}) !== false`;

function ruleFor({ kind, values }, old) {
  const allowNull = values.includes('null') ? '' : 'value == null || ';
  return `${allowNull}${OLD_RULES[kind](old)}`;
}

// A field has only one `validate`, so every old rule that it breaks goes into one line.
// `sameField` lists all the problems of the field, including this one.
function snippetFor({ kind, values, old, sameField = [{ kind, values }] }) {
  if (!old) return undefined;
  if (kind === 'required') return codeLine(`required: function () { return ${isBeingWritten(old.own)}; }`);
  if (!OLD_RULES[kind]) return undefined;
  const rules = sameField.filter((problem) => OLD_RULES[problem.kind]).map((problem) => ruleFor(problem, old));
  const one = rules.length === 1 ? rules[0] : `(${rules.map((rule) => `(${rule})`).join(' && ')})`;
  // Beside `type: [String]`, a validator gets the whole list instead of one item.
  const all = old.isBesideList ? `[].concat(value ?? []).every((value) => ${one})` : one;
  const snippet = codeLine(`validate: function (value) { return !(${isBeingWritten(old.own)}) || ${all}; }`);
  return snippet?.length <= MAX_SNIPPET_LENGTH ? snippet : undefined;
}

const LAST_RELEASE = 'once release 1 is the oldest version you would roll back to';
const NOT_YET = 'New code cannot write them until release 2, so the feature that needs them has to wait.';

function stepsFor(finding) {
  const { kind, old, current } = finding;
  const name = `\`${old?.own ?? finding.field}\``;
  const snippet = snippetFor(finding);
  if (kind === 'cast') {
    return [
      `Do not change the type of ${name}, because its records already exist. Keep the field as it was.`,
      'Release 1: add a new field with the new type, write both fields, and copy the existing values over.',
      `Release 2: ${LAST_RELEASE}, stop using the old field.`,
    ];
  }
  if (kind === 'required') {
    return [
      `Release 1: keep ${current ? '' : 'the field and keep '}writing ${name}, but accept records without it. Use this in place of its \`required\`:`,
      ...(snippet ? [{ code: snippet }] : []),
      `Release 2: ${LAST_RELEASE}, ${current ? 'make it optional' : 'remove the field'}.`,
    ];
  }
  if (snippet) {
    const combine = current?.custom.length > 0 ? ', together with the validator it already has' : '';
    return [
      `Release 1: keep the new schema so that it can read these values, but refuse to write them yet. Add this to ${name}${combine}:`,
      { code: snippet },
      NOT_YET,
      `Release 2: ${LAST_RELEASE}, remove that line and start writing them.`,
    ];
  }
  return [
    `Release 1: accept these values when they are read, but keep the old rule for ${name} on values that are being written, ` +
      `which is when \`${isBeingWritten(old?.own ?? finding.field)}\`.`,
    `Release 2: ${LAST_RELEASE}, remove the old rule.`,
  ];
}

module.exports = { snippetFor, stepsFor };
