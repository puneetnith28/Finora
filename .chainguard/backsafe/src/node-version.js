// Tells when a project asks for another Node.js version than the one of the check.
// Only the major version is compared, and what cannot be understood is not reported.
const { readManifest } = require('./packages');
const { ancestors, inDir } = require('./tree');

const VERSION_FILES = ['.nvmrc', '.node-version'];
const COMPARATOR = /^(>=|<=|>|<|\^|~|=)?v?(\d+)((?:\.(?:\d+|x|\*))*)(?:-[\w.]+)?$/i;

function admitsPart(part, major) {
  if (part === '*' || part === 'x') return true;
  const [, operator, number, rest] = part.match(COMPARATOR) ?? [];
  if (number === undefined) return undefined;
  const wanted = Number(number);
  if (operator === '>=' || operator === '>') return major >= wanted;
  if (operator === '<=') return major <= wanted;
  if (operator === '<') return /[1-9]/.test(rest) ? major <= wanted : major < wanted;
  return major === wanted;
}

function admitsAll(range, major) {
  const parts = range
    .replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2')
    .replace(/([<>=^~])\s+/g, '$1')
    .split(/\s+/)
    .filter(Boolean);
  const results = parts.map((part) => admitsPart(part, major));
  return results.length === 0 || results.includes(undefined) ? undefined : results.every(Boolean);
}

// Whether a range allows a major version, or undefined when that is unclear.
function admits(range, major) {
  const results = range.split('||').map((part) => admitsAll(part.trim(), major));
  if (results.includes(true)) return true;
  return results.includes(undefined) ? undefined : false;
}

// The closest file that names a version. A version file wins over package.json.
function wantedVersion(tree, dir) {
  for (const folder of ancestors(inDir(dir, 'package.json'))) {
    for (const name of VERSION_FILES) {
      const file = inDir(folder, name);
      if (tree.has(file)) return { file, range: tree.read(file).trim() };
    }
    const range = readManifest(tree, folder)?.engines?.node;
    if (typeof range === 'string') return { file: inDir(folder, 'package.json'), range };
  }
  return undefined;
}

function nodeVersionNote(tree, dir, running = process.versions.node) {
  const wanted = wantedVersion(tree, dir);
  if (!wanted || admits(wanted.range, Number.parseInt(running, 10)) !== false) return undefined;
  return `${wanted.file} asks for Node.js ${wanted.range}, but this check runs on ${running}. ` +
    'A model that behaves differently there is not noticed.';
}

module.exports = { admits, nodeVersionNote };
