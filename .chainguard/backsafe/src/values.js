const { instanceOf } = require('./fields');

// Fixed values for each type. Nothing here is random, so a rerun cannot change a verdict.

// The first text is not a number, so that a field that used to be a number notices.
// The others satisfy the patterns that projects commonly use.
const TEXTS = [
  'sample', 'SAMPLE', 'Sample', 'sample@example.com', 'https://example.com/sample', '5550100000', '+15550100000',
  '555-010-0000', '2027-01-01', '2027-01-01T00:00:00.000Z', '12:30', '#336699', '0123456789abcdef01234567',
  '123e4567-e89b-42d3-a456-426614174000', '192.0.2.1', 'Sample1!sample', 'sample-text', 'en', 'US', 'en-US', 'USD',
  '12345', '1234', '1.0.0', '10', '1', 'a', 'A',
];
const NUMBERS = [1, 0, 2, 10, 100, 1000, 1.5, -1, 2 ** 40];
const DATES = ['2027-01-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z'].map((text) => new Date(text));
const OBJECT_ID = '0123456789abcdef01234567';
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const MAX_TEXT_LENGTH = 100_000;

const unique = (values) => [...new Set(values)];

function textOfLength(length, text = 'sample') {
  return text.padEnd(length, 'x').slice(0, length);
}

function texts({ minlength = 0, maxlength = Infinity }) {
  const fit = (text) => textOfLength(Math.min(Math.max(text.length, minlength), maxlength), text);
  return unique(TEXTS.map(fit)).filter((text) => text.length <= MAX_TEXT_LENGTH);
}

function numbers({ min, max }) {
  const inRange = (value) => (min === undefined || value >= min) && (max === undefined || value <= max);
  return unique([...NUMBERS.filter(inRange), min, max].filter((value) => value !== undefined));
}

function dates({ min, max }) {
  const limits = [min, max].filter((value) => value !== undefined).map((value) => new Date(value));
  const inRange = (date) => (min === undefined || date >= new Date(min)) && (max === undefined || date <= new Date(max));
  return [...DATES.filter(inRange), ...limits];
}

// Values to try for a field, best first. Mongoose converts them to the exact type.
function candidatesFor(type, rules) {
  if (rules.enum.length > 0) return rules.enum;
  switch (instanceOf(type)) {
    case 'String':
      return texts(rules);
    case 'Number':
    case 'Double':
      return numbers(rules);
    case 'Int32':
      return numbers(rules).filter((value) => Number.isInteger(value) && Math.abs(value) < 2 ** 31);
    case 'BigInt':
      return numbers(rules).filter(Number.isInteger).map(BigInt);
    case 'Decimal128':
      return numbers(rules).map((value) => String(value + 0.5));
    case 'Boolean':
      return [true, false];
    case 'Date':
      return dates(rules);
    case 'ObjectId':
      return [OBJECT_ID];
    case 'UUID':
      return [UUID];
    case 'Buffer':
      return [Buffer.from('sample')];
    case 'Mixed':
      return [{ sample: true }, 'sample', 1, ['sample']];
    case 'Union':
      return type.schemaTypes.flatMap((option) => candidatesFor(option, { enum: [] }));
    default:
      // A type added by a plugin. One of these may fit.
      return ['sample', 1, true, DATES[0]];
  }
}

const shift = (value, amount) => (value === undefined ? [] : [value + amount]);

// Values at the limits of the new schema, and just past the limits of the old one.
function limitValues(type, rules, old = {}) {
  if (type.instance === 'String') {
    const lengths = [rules.minlength, rules.maxlength, ...shift(old.minlength, -1), ...shift(old.maxlength, 1)];
    return lengths.filter((length) => length >= 0 && length <= MAX_TEXT_LENGTH).map((length) => textOfLength(length));
  }
  if (['Number', 'Double', 'Int32'].includes(type.instance)) {
    const own = [rules.min, rules.max, ...shift(old.min, -1), ...shift(old.max, 1)];
    return own.filter((value) => typeof value === 'number');
  }
  if (type.instance === 'Date') {
    const time = (value) => (value === undefined ? undefined : new Date(value).getTime());
    return [time(rules.min), time(rules.max), ...shift(time(old.min), -1), ...shift(time(old.max), 1)]
      .filter(Number.isFinite)
      .map((value) => new Date(value));
  }
  return [];
}

module.exports = { candidatesFor, limitValues };
