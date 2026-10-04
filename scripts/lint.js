#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRECTORIES = new Set([
  '.git', '.mimosa', '.playwright-mcp', '.rollback', '.zcode',
  'archives', 'backups', 'node_modules',
]);
const DYNAMIC_EXECUTION_RULES = [
  { rule: 'direct-eval', pattern: /(^|[^\w$])eval\s*\(/g },
  { rule: 'function-constructor', pattern: /(^|[^\w$])new\s+Function\s*\(/g },
  { rule: 'vm-code-execution', pattern: /vm\.(?:runInThisContext|runInNewContext|compileFunction)\s*\(/g },
  { rule: 'string-timer-callback', pattern: /set(?:Timeout|Interval)\s*\(\s*["']/g },
];

function toRelative(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join('/');
}

function isProductionJavaScript(relativePath) {
  return relativePath === 'server.js'
    || relativePath.startsWith('lib/')
    || relativePath.startsWith('public/');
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
      } else if (entry.isFile()) {
        const extension = path.extname(entry.name).toLowerCase();
        if (['.js', '.cjs', '.mjs', '.json'].includes(extension)) files.push(absolute);
      }
    }
  }
  return files.sort();
}

function lineAt(source, index) {
  return source.slice(0, index).split(/\r?\n/).length;
}

function locationFromNodeCheck(stderr) {
  const match = String(stderr || '').match(/:(\d+):(\d+)\)?/);
  return match ? Number(match[1]) : null;
}

function lintRoot(root = ROOT) {
  const findings = [];
  let javascriptCount = 0;
  let jsonCount = 0;

  for (const filePath of walk(root)) {
    const relativePath = toRelative(root, filePath);
    const extension = path.extname(filePath).toLowerCase();
    let source;
    try {
      source = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      findings.push({ path: relativePath, kind: 'read', rule: error.code || 'read-failed', line: null });
      continue;
    }

    if (extension === '.json') {
      jsonCount += 1;
      try {
        JSON.parse(source);
      } catch (_) {
        findings.push({ path: relativePath, kind: 'syntax', rule: 'JSON.parse', line: null });
      }
      continue;
    }

    javascriptCount += 1;
    const checked = spawnSync(process.execPath, ['--check', filePath], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (checked.status !== 0) {
      findings.push({
        path: relativePath,
        kind: 'syntax',
        rule: 'node --check',
        line: locationFromNodeCheck(checked.stderr),
      });
    }

    if (extension !== '.mjs') {
      try {
        new vm.Script(source, { filename: relativePath });
      } catch (error) {
        findings.push({
          path: relativePath,
          kind: 'syntax',
          rule: 'vm.Script',
          line: typeof error.lineNumber === 'number' ? error.lineNumber + 1 : null,
        });
      }
    }

    if (isProductionJavaScript(relativePath)) {
      for (const { rule, pattern } of DYNAMIC_EXECUTION_RULES) {
        pattern.lastIndex = 0;
        for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
          findings.push({ path: relativePath, kind: 'security', rule, line: lineAt(source, match.index) });
        }
      }
    }
  }

  return { valid: findings.length === 0, root, javascriptCount, jsonCount, findings };
}

function formatReport(report) {
  return JSON.stringify({
    valid: report.valid,
    javascriptFiles: report.javascriptCount,
    jsonFiles: report.jsonCount,
    findings: report.findings,
  }, null, 2) + '\n';
}

if (require.main === module) {
  const report = lintRoot();
  process.stdout.write(formatReport(report));
  process.exitCode = report.valid ? 0 : 1;
}

module.exports = { lintRoot, formatReport, isProductionJavaScript };
