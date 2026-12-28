// Text that ends up in the log. Everything from the repository is untrusted: it must
// not start a line of its own, and it must not reveal a connection string.
const MAX_LINE_LENGTH = 500;
const MAX_VALUE_LENGTH = 60;
const CREDENTIALS = /\b([a-z][a-z0-9+.-]*):\/\/[^\s/@'"`]*@/gi;
const MONGODB_ADDRESS = /\bmongodb(\+srv)?:\/\/[^\s'"`]+/gi;

const maskSecrets = (text) =>
  text.replace(MONGODB_ADDRESS, 'mongodb$1://[hidden]').replace(CREDENTIALS, '$1://[hidden]@');

// Control characters could move the cursor or start a line of their own.
function oneLine(text, limit = MAX_LINE_LENGTH) {
  const line = maskSecrets(String(text).replace(/[\s\p{Cc}]+/gu, ' ').trim());
  return line.length > limit ? `${line.slice(0, limit)}...` : line;
}

// Code from BackSafe with values from the project in it. Changing a value would change
// what the code does, so a value that must not be printed means no code at all.
const INVISIBLE = /[^\S ]|[\p{Cc}\u200b-\u200f\u202a-\u202e\u2060-\u2069]/gu;
function codeLine(code) {
  const isUnsafe = maskSecrets(code) !== code || new RegExp(`\\\\(?:${INVISIBLE.source})`, 'u').test(code);
  if (isUnsafe) return undefined;
  return code.replace(INVISIBLE, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// A value as a person would write it in code.
function showValue(value) {
  if (value === undefined) return 'no value';
  if (typeof value === 'string' && value.length > MAX_VALUE_LENGTH) return `text of ${value.length} characters`;
  let text;
  try {
    text = typeof value === 'bigint' ? String(value) : JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return oneLine(text, MAX_VALUE_LENGTH);
}

const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;

// A folder in a sentence. The root of the repository has no name of its own.
const folderName = (dir) => (dir === '.' ? 'The project' : dir);

module.exports = { codeLine, count, folderName, oneLine, showValue };
