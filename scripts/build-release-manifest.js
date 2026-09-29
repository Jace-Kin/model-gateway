#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_ALLOWLIST = path.resolve(ROOT, 'release-files.json');
const EXCLUDED_SEGMENTS = new Set([
  '.git', '.rollback', '.tmp', 'backups', 'fixtures', 'node_modules', 'scripts', 'test', 'tests',
]);
const EXCLUDED_FILENAMES = new Set([
  'config.json', 'state.json', 'metrics.json', 'gateway.log', 'server.out',
  'tokenrouter-pricing.json', 'bm-op-query.json',
]);
const EXCLUDED_PREFIXES = [
  '.tmp-', 'launch-', 'official-page-check-', 'probe-', 'sensenova-official-', 'test',
];
const EXCLUDED_EXTENSIONS = new Set(['.log', '.bak', '.backup', '.tmp', '.swp']);
const RESEARCH_PATTERN = /(?:^|[-_.])(?:evidence|research|notes|coverage)(?:[-_.]|$)/i;

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function normalizeRelative(value) {
  const normalized = toPosix(path.normalize(String(value || '').trim())).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.' || path.isAbsolute(normalized) || /(^|\/)\.\.(\/|$)/.test(normalized)) {
    throw new Error('allowlist entries must stay inside the project');
  }
  return normalized;
}

function isForbiddenReleasePath(relativePath) {
  const normalized = normalizeRelative(relativePath);
  const segments = normalized.split('/');
  const base = segments[segments.length - 1];
  const extension = path.posix.extname(base).toLowerCase();
  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment))) return true;
  if (EXCLUDED_FILENAMES.has(base)) return true;
  if (EXCLUDED_PREFIXES.some((prefix) => base.toLowerCase().startsWith(prefix.toLowerCase()))) return true;
  if (EXCLUDED_EXTENSIONS.has(extension) || base.endsWith('~')) return true;
  if (RESEARCH_PATTERN.test(base)) return true;
  return false;
}

function validateAllowlist(allowlist) {
  const errors = [];
  if (!allowlist || typeof allowlist !== 'object' || Array.isArray(allowlist)) {
    return { valid: false, errors: [{ field: '$', rule: 'allowlist-object' }] };
  }
  if (allowlist.schemaVersion !== 1) errors.push({ field: 'schemaVersion', rule: 'must-be-1' });
  if (!Array.isArray(allowlist.include) || allowlist.include.length === 0) {
    errors.push({ field: 'include', rule: 'must-be-non-empty-array' });
  }
  if (!Array.isArray(allowlist.exclude) || allowlist.exclude.length === 0) {
    errors.push({ field: 'exclude', rule: 'must-be-non-empty-array' });
  }
  for (const entry of allowlist.include || []) {
    try {
      const relative = normalizeRelative(entry);
      if (isForbiddenReleasePath(relative)) errors.push({ field: `include.${relative}`, rule: 'forbidden-release-path' });
    } catch (_) {
      errors.push({ field: 'include', rule: 'invalid-path' });
    }
  }
  return { valid: errors.length === 0, errors };
}

function walkDirectory(root, relativeDirectory) {
  const absoluteDirectory = path.join(root, ...relativeDirectory.split('/'));
  const files = [];
  const stack = [absoluteDirectory];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile()) files.push(toPosix(path.relative(root, absolute)));
    }
  }
  return files;
}

function buildManifest(root = ROOT, allowlistPath = DEFAULT_ALLOWLIST) {
  let allowlist;
  try {
    allowlist = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
  } catch (_) {
    return { valid: false, allowlistPath, files: [], totalBytes: 0, errors: [{ field: '$', rule: 'allowlist-unreadable-or-invalid' }] };
  }
  const validation = validateAllowlist(allowlist);
  if (!validation.valid) {
    return { valid: false, allowlistPath, files: [], totalBytes: 0, errors: validation.errors };
  }

  const files = [];
  const errors = [];
  let totalBytes = 0;
  for (const entry of allowlist.include) {
    const relative = normalizeRelative(entry);
    const absolute = path.join(root, ...relative.split('/'));
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch (_) {
      errors.push({ field: relative, rule: 'missing-include' });
      continue;
    }
    if (stat.isDirectory()) files.push(...walkDirectory(root, relative));
    else if (stat.isFile()) files.push(relative);
    else errors.push({ field: relative, rule: 'unsupported-include-type' });
  }

  const uniqueFiles = [...new Set(files)].sort();
  for (const relative of uniqueFiles) {
    if (isForbiddenReleasePath(relative)) {
      errors.push({ field: relative, rule: 'forbidden-release-path' });
      continue;
    }
    try {
      totalBytes += fs.statSync(path.join(root, ...relative.split('/'))).size;
    } catch (_) {
      errors.push({ field: relative, rule: 'release-file-unreadable' });
    }
  }
  const safeFiles = uniqueFiles.filter((relative) => !isForbiddenReleasePath(relative));
  return { valid: errors.length === 0, allowlistPath, files: safeFiles, totalBytes, errors };
}

function formatReport(report) {
  return JSON.stringify({
    valid: report.valid,
    fileCount: report.files.length,
    totalBytes: report.totalBytes,
    files: report.files,
    errors: report.errors,
  }, null, 2) + '\n';
}

function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const unsupported = argv.filter((argument) => argument !== '--check');
  if (unsupported.length) {
    stderr.write('release manifest supports only --check\n');
    return 2;
  }
  const report = buildManifest();
  (report.valid ? stdout : stderr).write(formatReport(report));
  return report.valid ? 0 : 1;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  ROOT,
  DEFAULT_ALLOWLIST,
  normalizeRelative,
  isForbiddenReleasePath,
  validateAllowlist,
  buildManifest,
  formatReport,
  main,
};
