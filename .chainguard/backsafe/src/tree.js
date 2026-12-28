const fs = require('node:fs');
const path = require('node:path');

function readFromDisk(root, file) {
  const absolute = path.join(root, file);
  try {
    return fs.lstatSync(absolute).isFile() ? fs.readFileSync(absolute, 'utf8') : '';
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// The tracked files of one side of the comparison. Paths use forward slashes
// and are relative to the repository root.
function createTree(root, files, load = (file) => readFromDisk(root, file)) {
  const known = new Set(files);
  const cache = new Map();

  function read(file) {
    if (!known.has(file)) return undefined;
    // Git may give the files on disk Windows line endings, but not those of a revision.
    if (!cache.has(file)) cache.set(file, load(file)?.replaceAll('\r\n', '\n'));
    return cache.get(file);
  }

  return { root, files: [...known].sort(), has: (file) => known.has(file), read };
}

// The directories above a file, closest first, ending with the root.
function ancestors(file) {
  const dirs = [];
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    dirs.push(dir);
    if (dir === '.') return dirs;
  }
}

const inDir = (dir, name) => path.posix.join(dir, name);

module.exports = { ancestors, createTree, inDir };
