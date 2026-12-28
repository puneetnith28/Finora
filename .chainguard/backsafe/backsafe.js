#!/usr/bin/env node
const { start } = require('./src/main');

start({ root: process.cwd(), env: process.env }).then((exitCode) => {
  process.exitCode = exitCode;
});
