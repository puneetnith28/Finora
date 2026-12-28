const fs = require('node:fs');
const path = require('node:path');

const MARKER = 'created-by-backsafe';

function createWorkDir(workDir) {
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, MARKER), '');
}

// Removes the temporary folder, but never one that belongs to the project.
function removeWorkDir(workDir) {
  if (!fs.existsSync(workDir)) return;
  if (!fs.existsSync(path.join(workDir, MARKER))) {
    throw new Error(`${path.basename(workDir)} already exists and was not created by BackSafe. Remove or rename it.`);
  }
  // Windows may hold on to a file for a moment after its process has ended.
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// Unpacks the base revision into `workDir/old`.
function extractBase(git, base, workDir) {
  const oldRoot = path.join(workDir, 'old');
  createWorkDir(workDir);
  fs.mkdirSync(oldRoot, { recursive: true });
  git.unpack(base, oldRoot, path.join(workDir, 'index'));
  return oldRoot;
}

module.exports = { extractBase, removeWorkDir };
