#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_CONFIG = path.join(ROOT, 'config.json');
const DEFAULT_HISTORY_ROOT = path.join(ROOT, 'backups');
const MAX_CONFIG_BYTES = 64 * 1024 * 1024;

class RotationReportError extends Error {
  constructor(message, code = 'REPORT_ERROR') {
    super(message);
    this.name = 'RotationReportError';
    this.code = code;
  }
}

function isNonEmptySecret(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function credentialFingerprint(channel, credentialType, value) {
  return crypto.createHash('sha256').update(channel, 'utf8').update('\0', 'utf8').update(credentialType, 'utf8').update('\0', 'utf8').update(value, 'utf8').digest('hex');
}

function readConfig(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    throw new RotationReportError(`无法读取配置文件: ${filePath}`, 'CONFIG_UNREADABLE');
  }
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new RotationReportError(`配置文件无效或过大: ${filePath}`, 'CONFIG_INVALID');
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    throw new RotationReportError(`配置文件不是有效 JSON: ${filePath}`, 'CONFIG_INVALID');
  }
}

function walkJsonFiles(directory) {
  const files = [];
  const stack = [directory];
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
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.json') files.push(absolute);
    }
  }
  return files.sort();
}

function priorityFor(inUse, appearedInHistory) {
  if (inUse && appearedInHistory) return 'P0';
  if (inUse) return 'P1';
  if (appearedInHistory) return 'P2';
  return 'P3';
}

function stepsFor(inUse, appearedInHistory) {
  if (inUse && appearedInHistory) {
    return [
      '在对应控制台创建替代凭据。',
      '更新当前配置并完成最小连通性验证。',
      '撤销旧凭据并检查调用日志。',
      '重新生成报告确认旧凭据不再使用。',
    ];
  }
  if (inUse) {
    return [
      '确认凭据的所有权和用途。',
      '安排替代凭据轮换。',
      '在替换后撤销当前凭据。',
    ];
  }
  if (appearedInHistory) {
    return [
      '确认该凭据已停用且无可用调用。',
      '从维护副本和发布包中移除。',
      '清理历史副本并复验。',
    ];
  }
  return ['无需操作。'];
}

function buildRotationReport({ currentFiles, historyFiles = [] }) {
  if (!Array.isArray(currentFiles) || currentFiles.length === 0) throw new RotationReportError('至少需要一个当前配置文件', 'INVALID_INPUT');
  const currentCredentials = new Set();
  const historyCredentials = new Set();
  const identityByFingerprint = new Map();

  function collect(filePath, target) {
    const credentials = new Set();
    const config = readConfig(filePath);
    const add = (channel, credentialType, value) => {
      if (!isNonEmptySecret(value)) return;
      const safeChannel = String(channel || 'unknown').trim() || 'unknown';
      const fingerprint = credentialFingerprint(safeChannel, credentialType, value);
      target.add(fingerprint);
      identityByFingerprint.set(fingerprint, { channel: safeChannel, credentialType });
    };
    if (config.gateway && typeof config.gateway === 'object') {
      add('gateway', 'api-key', config.gateway.apiKey);
      add('gateway', 'admin-token', config.gateway.adminToken);
    }
    if (Array.isArray(config.providers)) {
      for (const provider of config.providers) {
        if (!provider || typeof provider !== 'object') continue;
        const channel = isNonEmptySecret(provider.name) ? provider.name.trim() : 'unknown-provider';
        add(channel, 'api-key', provider.apiKey);
        if (Array.isArray(provider.keys)) for (const key of provider.keys) add(channel, 'api-key', key);
      }
    }
    if (Array.isArray(config.tokens)) {
      for (const token of config.tokens) if (token && typeof token === 'object') add('gateway', 'client-token', token.key);
    }
    if (Array.isArray(config.routeGroups)) {
      for (const group of config.routeGroups) {
        const keysByProvider = group && typeof group === 'object' ? group.keysByProvider : null;
        if (!keysByProvider || typeof keysByProvider !== 'object' || Array.isArray(keysByProvider)) continue;
        for (const [channel, keys] of Object.entries(keysByProvider)) if (Array.isArray(keys)) for (const key of keys) add(channel, 'api-key', key);
      }
    }
    if (config.oauth && typeof config.oauth === 'object' && Array.isArray(config.oauth.providers)) {
      for (const provider of config.oauth.providers) {
        if (!provider || typeof provider !== 'object') continue;
        const channel = isNonEmptySecret(provider.name) ? provider.name.trim() : 'unknown-oauth-provider';
        add(channel, 'access-token', provider.accessToken);
        add(channel, 'refresh-token', provider.refreshToken);
        add(channel, 'client-secret', provider.clientSecret);
      }
    }
  }

  for (const filePath of currentFiles) collect(filePath, currentCredentials);
  for (const filePath of [...new Set(historyFiles.map((value) => path.resolve(value)))]) collect(filePath, historyCredentials);

  const report = [];
  for (const fingerprint of new Set([...currentCredentials, ...historyCredentials])) {
    const identity = identityByFingerprint.get(fingerprint);
    if (!identity) continue;
    const inUse = currentCredentials.has(fingerprint);
    const appearedInHistory = historyCredentials.has(fingerprint);
    report.push({
      channel: identity.channel,
      credentialType: identity.credentialType,
      history: appearedInHistory,
      inUse,
      priority: priorityFor(inUse, appearedInHistory),
      steps: stepsFor(inUse, appearedInHistory),
    });
  }
  report.sort((left, right) => left.channel.localeCompare(right.channel)
    || left.credentialType.localeCompare(right.credentialType)
    || left.priority.localeCompare(right.priority));
  return report;
}

function parseArgs(argv) {
  const options = { currentFiles: [], historyFiles: [], historyRoot: DEFAULT_HISTORY_ROOT };
  let explicitHistory = false;
  while (argv.length) {
    const argument = argv.shift();
    if (argument === '--config' || argument === '--current') {
      if (!argv.length) throw new RotationReportError(`${argument} 缺少路径`, 'INVALID_ARGUMENT');
      options.currentFiles.push(path.resolve(argv.shift()));
    } else if (argument === '--history') {
      if (!argv.length) throw new RotationReportError('--history 缺少路径', 'INVALID_ARGUMENT');
      options.historyFiles.push(path.resolve(argv.shift()));
      explicitHistory = true;
    } else if (argument === '--history-root') {
      if (!argv.length) throw new RotationReportError('--history-root 缺少路径', 'INVALID_ARGUMENT');
      options.historyRoot = path.resolve(argv.shift());
      explicitHistory = true;
    } else if (argument === '--help' || argument === '-h') {
      options.help = true;
    } else {
      throw new RotationReportError(`不支持的参数: ${argument}`, 'INVALID_ARGUMENT');
    }
  }
  if (options.currentFiles.length === 0) options.currentFiles = [DEFAULT_CONFIG];
  if (options.currentFiles.length === 1 && options.currentFiles[0] === DEFAULT_CONFIG && !explicitHistory && fs.existsSync(options.historyRoot)) {
    options.historyFiles = walkJsonFiles(options.historyRoot);
  }
  return options;
}

function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  try {
    const options = parseArgs(argv);
    if (options.help) {
      stdout.write('用法: node scripts/generate-provider-key-rotation-report.js [--config <path>] [--history <path>] [--history-root <directory>]\n');
      return 0;
    }
    const report = buildRotationReport(options);
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    const safeError = error instanceof RotationReportError
      ? { error: error.code, message: error.message }
      : { error: 'UNEXPECTED_ERROR', message: '轮换报告生成失败' };
    stderr.write(`${JSON.stringify(safeError, null, 2)}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  ROOT,
  buildRotationReport,
  credentialFingerprint,
  priorityFor,
  stepsFor,
  walkJsonFiles,
  parseArgs,
  main,
};
