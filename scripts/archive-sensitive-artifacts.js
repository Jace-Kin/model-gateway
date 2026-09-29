#!/usr/bin/env node
'use strict';

const path = require('node:path');
const {
  ArchiveError,
  buildArchivePlan,
  applyArchive,
  verifyArchive,
  restoreArchive,
} = require('../lib/crypto-archive');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SOURCES = Object.freeze(['config.json', 'state.json', 'metrics.json', 'gateway.log', 'server.out']);
const PASSPHRASE_ENV = 'MODEL_GATEWAY_ARCHIVE_PASSPHRASE';

function usage() {
  return [
    '用法:',
    '  node scripts/archive-sensitive-artifacts.js dry-run [--input <path>] [--key-mode dpapi|passphrase]',
    '  node scripts/archive-sensitive-artifacts.js apply --archive <directory> --expected-plan-hash <sha256> [--key-mode dpapi|passphrase]',
    '  node scripts/archive-sensitive-artifacts.js verify --archive <directory> --expected-archive-hash <sha256>',
    '  node scripts/archive-sensitive-artifacts.js restore --archive <directory> --output <directory> --expected-archive-hash <sha256>',
    '',
    '默认输入: config.json state.json metrics.json gateway.log server.out',
    `passphrase 仅从环境变量 ${PASSPHRASE_ENV} 读取，不接受命令行明文。`,
  ].join('\n');
}

function parseArgs(argv) {
  const args = argv.slice();
  const mode = args.shift();
  const options = { root: ROOT, sources: [], keyMode: 'dpapi' };
  while (args.length) {
    const argument = args.shift();
    if (argument === '--input') {
      if (!args.length) throw new ArchiveError('--input 缺少路径', 'INVALID_ARGUMENT');
      options.sources.push(args.shift());
    } else if (argument === '--archive') {
      options.archiveDirectory = args.shift();
    } else if (argument === '--output') {
      options.outputDirectory = args.shift();
    } else if (argument === '--root') {
      options.root = args.shift();
    } else if (argument === '--key-mode') {
      options.keyMode = args.shift();
    } else if (argument === '--expected-plan-hash' || argument === '--expected-plan') {
      options.expectedPlanHash = args.shift();
    } else if (argument === '--expected-archive-hash' || argument === '--expected-archive') {
      options.expectedArchiveHash = args.shift();
    } else if (argument === '--help' || argument === '-h') {
      options.help = true;
    } else {
      throw new ArchiveError(`不支持的参数: ${argument}`, 'INVALID_ARGUMENT');
    }
  }
  if (options.sources.length === 0) options.sources = [...DEFAULT_SOURCES];
  options.root = path.resolve(options.root);
  if (options.archiveDirectory) options.archiveDirectory = path.resolve(options.archiveDirectory);
  if (options.outputDirectory) options.outputDirectory = path.resolve(options.outputDirectory);
  return { mode, options };
}

function requireValue(value, label) {
  if (!value) throw new ArchiveError(`缺少 ${label}`, 'INVALID_ARGUMENT');
  return value;
}

function passphraseFromEnvironment() {
  return process.env[PASSPHRASE_ENV] || '';
}

function main(argv = process.argv.slice(2), io = {}, allowedModes = ['dry-run', 'apply', 'verify', 'restore']) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let parsed;
  try {
    if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
      stdout.write(`${usage()}\n`);
      return 0;
    }
    parsed = parseArgs(argv);
    const { mode, options } = parsed;
    if (options.help) {
      stdout.write(`${usage()}\n`);
      return 0;
    }
    if (!allowedModes.includes(mode)) throw new ArchiveError(`不支持的模式: ${mode || '<missing>'}`, 'INVALID_MODE');
    let result;
    if (mode === 'dry-run') {
      const plan = buildArchivePlan({ root: options.root, sources: options.sources, keyMode: options.keyMode });
      result = { mode, planHash: plan.planHash, plan };
    } else if (mode === 'apply') {
      requireValue(options.archiveDirectory, '--archive');
      requireValue(options.expectedPlanHash, '--expected-plan-hash');
      result = {
        mode,
        ...applyArchive({
          root: options.root,
          sources: options.sources,
          keyMode: options.keyMode,
          passphrase: passphraseFromEnvironment(),
          archiveDirectory: options.archiveDirectory,
          expectedPlanHash: options.expectedPlanHash,
        }),
      };
    } else if (mode === 'verify') {
      requireValue(options.archiveDirectory, '--archive');
      result = { mode, ...verifyArchive(options.archiveDirectory, { passphrase: passphraseFromEnvironment(), expectedArchiveHash: options.expectedArchiveHash }) };
    } else {
      requireValue(options.archiveDirectory, '--archive');
      requireValue(options.outputDirectory, '--output');
      result = {
        mode,
        ...restoreArchive(options.archiveDirectory, {
          outputDirectory: options.outputDirectory,
          passphrase: passphraseFromEnvironment(),
          expectedArchiveHash: options.expectedArchiveHash,
        }),
      };
    }
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    const safeError = error instanceof ArchiveError
      ? { error: error.code, message: error.message }
      : { error: 'UNEXPECTED_ERROR', message: '归档命令执行失败' };
    stderr.write(`${JSON.stringify(safeError, null, 2)}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { ROOT, DEFAULT_SOURCES, PASSPHRASE_ENV, parseArgs, main, usage };
