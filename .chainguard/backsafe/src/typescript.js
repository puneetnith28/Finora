const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { runNpm } = require('./npm');
const { configFor } = require('./tsconfig');

const TOOL_DIR = path.join(__dirname, '..');
const LOADER = path.join(TOOL_DIR, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const TYPESCRIPT = /\.[cm]?tsx?$/;
const INSTALL_TIMEOUT_MS = 120_000;

// JavaScript that Node.js can run itself runs without the loader, as in production.
function needsLoader({ models }, { needsCompiler, optionsFor }) {
  return models.some(({ file, imports }) =>
    optionsFor(file).paths !== undefined || imports.some((name) => TYPESCRIPT.test(name) || needsCompiler(name)));
}

function installLoader() {
  if (fs.existsSync(LOADER)) return;
  const result = runNpm('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: TOOL_DIR,
    encoding: 'utf8',
    timeout: INSTALL_TIMEOUT_MS,
  });
  if (result.status !== 0) throw new Error(`installing the TypeScript loader failed: ${result.error?.message ?? result.stderr}`);
}

// The Node.js options and variables that make a process load TypeScript.
function loaderFor({ tree, root, file }) {
  const config = file && configFor(tree, file);
  return {
    nodeOptions: ['--import', pathToFileURL(LOADER).href],
    env: config ? { TSX_TSCONFIG_PATH: path.join(root, config) } : {},
  };
}

module.exports = { installLoader, loaderFor, needsLoader };
