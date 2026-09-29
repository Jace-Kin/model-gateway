#!/usr/bin/env node
'use strict';

const { main: archiveMain, usage } = require('./archive-sensitive-artifacts');

function main(argv = process.argv.slice(2), io = {}) {
  const args = argv.slice();
  if (args[0] === '--help' || args[0] === '-h' || args[0] == null) {
    (io.stdout || process.stdout).write(`${usage()}\n`);
    return 0;
  }
  if (args[0] !== 'verify' && args[0] !== 'restore') args.unshift('verify');
  return archiveMain(args, io, ['verify', 'restore']);
}

if (require.main === module) process.exitCode = main();

module.exports = { main, usage };
