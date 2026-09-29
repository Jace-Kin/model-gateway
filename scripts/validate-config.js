#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeConfig, inspectConfig, CONFIG_SCHEMA_VERSION } = require('../lib/config');
const { migrateConfig } = require('./migrate-config-v2');

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', 'config.json');

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function parseFileArgument(argv) {
  let file;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== '--file') continue;
    if (file || !argv[index + 1]) throw new Error('--file requires one path');
    file = argv[index + 1];
    index += 1;
  }
  if (argv.some((argument) => argument.startsWith('-') && argument !== '--file')) {
    throw new Error('unsupported argument');
  }
  return path.resolve(file || DEFAULT_CONFIG_PATH);
}

function diagnosticField(message) {
  const text = String(message || '');
  const separator = text.indexOf(':');
  if (separator <= 0) return '$';
  return text.slice(0, separator).replace(/^\$\s*/, '$');
}

function validateConfigFile(filePath = DEFAULT_CONFIG_PATH) {
  const resolvedPath = path.resolve(filePath);
  let before;
  let raw;
  try {
    before = fs.readFileSync(resolvedPath);
    raw = before.toString('utf8');
  } catch (error) {
    return {
      valid: false,
      readOnly: true,
      path: resolvedPath,
      mode: 'unreadable',
      errors: ['$'],
      warnings: [],
      details: [{ code: error.code || 'read-failed' }],
    };
  }

  const beforeHash = sha256(before);
  let config;
  try {
    config = JSON.parse(raw);
  } catch (_) {
    return {
      valid: false,
      readOnly: true,
      path: resolvedPath,
      mode: 'invalid-json',
      errors: ['$'],
      warnings: [],
      details: [{ code: 'invalid-json' }],
    };
  }

  let mode = 'current';
  try {
    if (config?.schemaVersion !== CONFIG_SCHEMA_VERSION) {
      mode = 'legacy-migrated-in-memory';
      config = migrateConfig(config, { mode: 'check', now: '2026-01-01T00:00:00.000Z' }).config;
    }
    config = normalizeConfig(config);
  } catch (_) {
    return {
      valid: false,
      readOnly: true,
      path: resolvedPath,
      mode,
      errors: ['$'],
      warnings: [],
      details: [{ code: 'normalization-failed' }],
    };
  }

  const inspection = inspectConfig(config);
  let afterHash = beforeHash;
  try {
    afterHash = sha256(fs.readFileSync(resolvedPath));
  } catch (_) {
    afterHash = '';
  }
  const unchanged = beforeHash === afterHash;
  const errors = [...new Set(inspection.errors.map(diagnosticField))];
  const warnings = [...new Set(inspection.warnings.map(diagnosticField))];
  if (!unchanged) errors.push('$');

  return {
    valid: inspection.valid && unchanged,
    readOnly: true,
    unchanged,
    path: resolvedPath,
    mode,
    schemaVersion: CONFIG_SCHEMA_VERSION,
    errors,
    warnings,
    details: [],
  };
}

function formatReport(report) {
  return JSON.stringify(report, null, 2) + '\n';
}

function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  try {
    const report = validateConfigFile(parseFileArgument(argv));
    (report.valid ? stdout : stderr).write(formatReport(report));
    return report.valid ? 0 : 1;
  } catch (error) {
    stderr.write('参数错误: --file requires one path\n');
    return 2;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  DEFAULT_CONFIG_PATH,
  parseFileArgument,
  diagnosticField,
  validateConfigFile,
  formatReport,
  main,
};
