#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRECTORIES = new Set([
  '.git', '.mimosa', '.playwright-mcp', '.rollback', '.zcode', '.secure-tmp',
  'archives', 'backups', 'fixtures', 'node_modules', 'research',
]);
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.json']);
const EXCLUDED_FILENAMES = new Set([
  'config.json', 'config.derived.json', 'state.json', 'metrics.json', 'gateway.log', 'server.out',
  'gateway.watchdog.log', 'gateway.watchdog.status.json',
  'tokenrouter-pricing.json', 'bm-op-query.json',
]);
const RESEARCH_NAME = /^(?:launch-|probe-|verify-|official-page-check-|sensenova-official-|model-gateway-.*notes|无价模型清单)/i;
const TEST_VALUE = /^(?:test|test-only|fake|dummy|example|secret|changed|stopped|new|never-send|must-not-send|must-not-leave-configured-host|provider-test-key-123456789|sk-gw-test-1234567890)$/i;
// 「refresh-token」这类光杆命名同样是测试夹具值（access/refresh token 的通用占位），
// 与 old-/new-/recovered- 前缀形态同源，单独补齐避免误报。
const TEST_VALUE_FRAGMENT = /(?:^|[._-])(?:test|fake|dummy|example)(?:[._-]|$)|never-send|must-not-(?:send|leave)|(?:old|new|recovered|refresh|injected)[-_.](?:access|refresh)[-_.]token|^(?:access|refresh)[-_.]token$|sk-gateway-local-/i;
const DYNAMIC_LITERAL = /\$\{|^(?:Bearer|Basic|Token)\s*$/i;
const RULES = [
  { rule: 'private-key', pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, field: '$' },
  { rule: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, field: '$' },
  { rule: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/g, field: '$' },
  { rule: 'provider-token', pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, field: '$' },
  {
    rule: 'credential-field-literal',
    pattern: /(^|[^A-Za-z0-9_$])(apiKey|adminToken|accessToken|secret|password|authorization|token)["']?\s*[:=]\s*(["'])([^"'\r\n]{6,})\3/gi,
    field: 'literal',
  },
];

function toRelative(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join('/');
}

function isTestPath(relativePath) {
  return relativePath.startsWith('tests/') || /(?:^|\/)test[^/]*\.[cm]?js$/i.test(relativePath);
}

function isExplicitTestValue(relativePath, value) {
  const trimmed = String(value || '').trim();
  if (trimmed === 'sk-gateway-local-2026') return true;
  if (!isTestPath(relativePath)) return false;
  if (/integration(?:-test)?/i.test(trimmed) && /^(?:sk-gw-|sk-gateway-|provider-test-)/i.test(trimmed)) return true;
  if (trimmed === 'hidden') return true;
  return TEST_VALUE.test(trimmed) || TEST_VALUE_FRAGMENT.test(trimmed);
}

function shouldScan(relativePath) {
  const base = path.posix.basename(relativePath);
  if (relativePath === 'scripts/secret-scan.js') return false;
  if (EXCLUDED_FILENAMES.has(base) || RESEARCH_NAME.test(base)) return false;
  if (base.startsWith('.tmp-')) return false;
  if (/\.(?:log|bak|backup|tmp|swp)$/i.test(base) || base.endsWith('~')) return false;
  return SOURCE_EXTENSIONS.has(path.posix.extname(base).toLowerCase());
}

function walk(root) {
  const files = [];
  const stack = [root];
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
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) stack.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = toRelative(root, absolute);
      if (shouldScan(relative)) files.push(absolute);
    }
  }
  return files.sort();
}

function lineAt(source, index) {
  return source.slice(0, index).split(/\r?\n/).length;
}

function scanText(relativePath, source) {
  const byLine = new Map();
  for (const definition of RULES) {
    definition.pattern.lastIndex = 0;
    for (let match = definition.pattern.exec(source); match; match = definition.pattern.exec(source)) {
      const value = definition.rule === 'credential-field-literal' ? match[4] : match[0];
      if (definition.rule === 'credential-field-literal' && DYNAMIC_LITERAL.test(String(value || '').trim())) continue;
      if (isExplicitTestValue(relativePath, value)) continue;
      const field = definition.rule === 'credential-field-literal'
        ? `$.${match[2]}`
        : definition.field;
      const finding = { path: relativePath, field, rule: definition.rule, line: lineAt(source, match.index) };
      const previous = byLine.get(finding.line);
      if (!previous || definition.rule === 'credential-field-literal') byLine.set(finding.line, finding);
    }
  }
  return [...byLine.values()].sort((left, right) => left.line - right.line);
}

function scanFiles(root, filePaths) {
  const findings = [];
  let filesScanned = 0;
  for (const filePath of filePaths) {
    const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
    const relative = toRelative(root, absolute);
    let source;
    try {
      source = fs.readFileSync(absolute, 'utf8');
    } catch (error) {
      findings.push({ path: relative, field: '$', rule: error.code || 'read-failed', line: null });
      continue;
    }
    filesScanned += 1;
    findings.push(...scanText(relative, source));
  }
  return { valid: findings.length === 0, filesScanned, findings };
}

function scanRoot(root = ROOT) {
  return scanFiles(root, walk(root));
}

function formatReport(report) {
  return JSON.stringify({
    valid: report.valid,
    filesScanned: report.filesScanned,
    findings: report.findings,
  }, null, 2) + '\n';
}

function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  if (argv.length) {
    stderr.write('secret scan does not accept file arguments\n');
    return 2;
  }
  const report = scanRoot();
  (report.valid ? stdout : stderr).write(formatReport(report));
  return report.valid ? 0 : 1;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  ROOT,
  isTestPath,
  isExplicitTestValue,
  shouldScan,
  scanText,
  scanFiles,
  scanRoot,
  formatReport,
  main,
};
