// Starts npm or npx. On Windows they are scripts that need a shell. Their JavaScript is
// started instead, because arguments from a project must never reach a shell.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const NPM_ON_WINDOWS = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin');

function runNpm(name, args, options) {
  if (process.platform !== 'win32') return spawnSync(name, args, options);
  return spawnSync(process.execPath, [path.join(NPM_ON_WINDOWS, `${name}-cli.js`), ...args], options);
}

module.exports = { runNpm };
