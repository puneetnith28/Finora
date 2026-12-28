// Small helpers for reading source text without a parser.

// A slash starts a pattern only where a value can start, otherwise it divides.
const PATTERN = /(?<=(?:^|[(,=:[!&|?{};+\n>]|\breturn)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//;
const TOKENS =
  /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//;
const STRING_OR_COMMENT = new RegExp(`${PATTERN.source}|${TOKENS.source}`, 'g');

const isComment = (token) => token.startsWith('//') || token.startsWith('/*');

const stripComments = (text) =>
  text.replace(STRING_OR_COMMENT, (token) => (isComment(token) ? ' ' : token));

// tsconfig.json and jsconfig.json allow comments and trailing commas.
function parseJsonWithComments(text) {
  const withoutTrailingCommas = stripComments(text.replace(/^\uFEFF/, '')).replace(
    /"(?:\\.|[^"\\\n])*"|,(?=\s*[}\]])/g,
    (token) => (token === ',' ? '' : token),
  );
  return JSON.parse(withoutTrailingCommas);
}

module.exports = { parseJsonWithComments, stripComments };
