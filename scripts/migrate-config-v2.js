#!/usr/bin/env node
'use strict';
// 配置 v2 价格治理迁移。默认只读；--apply 必须同时提供生产文件当前 SHA-256。
// 本脚本不会调用网络，也不会自动执行 --apply。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWriteFile } = require('../lib/atomic-file');
const { buildArchivePlan, applyArchive, verifyArchive } = require('../lib/crypto-archive');

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', 'config.json');
const BACKUP_DIR = path.resolve(__dirname, '..', 'backups');
const MODES = new Set(['--check', '--apply']);

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function priceSnapshot(model) {
  return {
    priceIn: model?.priceIn ?? null,
    priceOut: model?.priceOut ?? null,
    priceSource: model?.priceSource ?? null,
    promoFree: model?.promoFree ?? false,
    promoDiscount: model?.promoDiscount ?? null,
    promoText: model?.promoText ?? null,
  };
}

function dateSnapshot(model) {
  return {
    releasedAt: model?.releasedAt ?? null,
    releaseDate: model?.releaseDate ?? null,
    releaseSource: model?.releaseSource ?? null,
  };
}

function setNoPublicPrice(model, nowIso, keepMagicubeStatus = false) {
  model.priceIn = null;
  model.priceOut = null;
  model.priceSource = 'no-public-price';
  delete model.promoFree;
  delete model.promoDiscount;
  delete model.promoText;
  delete model.priceEvidence;
  model.priceStatus = keepMagicubeStatus ? 'modelscope-magicube' : 'unresolved';
  model.priceStatusUpdatedAt = nowIso;
}

function migrateConfig(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('config root must be an object');
  if (!Array.isArray(input.providers)) throw new Error('config.providers must be an array');
  const parsedNow = options.now instanceof Date
    ? options.now.getTime()
    : (typeof options.now === 'string' ? Date.parse(options.now) : Number(options.now || Date.now()));
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const config = clone(input);
  const reports = [];
  const providerReports = [];
  let changed = false;

  if (config.schemaVersion !== 2) {
    config.schemaVersion = 2;
    changed = true;
    providerReports.push({ provider: '(root)', action: 'set-schema-version', before: input.schemaVersion ?? null, after: 2, reason: '启用配置 schema v2' });
  }

  for (const provider of config.providers) {
    for (const model of provider.models || []) {
      const negativeSentinel = (model.priceIn != null && Number(model.priceIn) < 0) || (model.priceOut != null && Number(model.priceOut) < 0);
      if (negativeSentinel) {
        const before = { ...priceSnapshot(model), date: dateSnapshot(model) };
        const evidence = model.priceEvidence;
        setNoPublicPrice(model, nowIso, false);
        if (evidence) model.priceEvidence = evidence;
        reports.push({ provider: provider.name, model: model.id, action: 'clear-negative-price-sentinel', reason: '负价格是路由哨兵，不是可计费价格；不得进入成本或预算', before, after: { ...priceSnapshot(model), date: dateSnapshot(model) } });
      }
    }
    const name = String(provider?.name || '').toLowerCase();
    const providerBefore = {
      billingMode: provider.billingMode ?? null,
      docsFrom: provider.docs?.from ?? null,
    };

    if (name === 'dots') {
      if (provider.docs && provider.docs.from) delete provider.docs.from;
      for (const model of provider.models || []) {
        const before = { ...priceSnapshot(model), date: dateSnapshot(model), docsFrom: providerBefore.docsFrom };
        setNoPublicPrice(model, nowIso, false);
        const after = { ...priceSnapshot(model), date: dateSnapshot(model), docsFrom: provider.docs?.from ?? null };
        reports.push({ provider: provider.name, model: model.id, action: 'clear-cross-channel-price', reason: '移除 docs.from: zenmux；借源价格/免费不再可信', before, after });
      }
    }

    if (name === 'bai') {
      for (const model of provider.models || []) {
        const before = { ...priceSnapshot(model), date: dateSnapshot(model) };
        const emptyAuto = model.priceSource === 'auto' && model.priceIn == null && model.priceOut == null;
        if (emptyAuto) {
          delete model.priceSource;
          model.priceStatus = 'unresolved';
          model.priceStatusUpdatedAt = nowIso;
          reports.push({ provider: provider.name, model: model.id, action: 'resolve-empty-auto', reason: 'B.A.I 自有文档未解析到价格，空 auto 改为 unresolved', before, after: { ...priceSnapshot(model), date: dateSnapshot(model) } });
        } else {
          reports.push({ provider: provider.name, model: model.id, action: 'keep', reason: 'B.A.I 已有本渠道文档价或非 auto 状态，不做渠道级清空', before, after: { ...priceSnapshot(model), date: dateSnapshot(model) } });
        }
      }
    }

    if (name === 'modelscope') {
      provider.billingMode = 'modelscope-magicube';
      for (const model of provider.models || []) {
        const before = { ...priceSnapshot(model), date: dateSnapshot(model), billingMode: providerBefore.billingMode };
        const source = model.priceSource;
        const shouldClear = source === 'auto' || source === 'upstream-estimate' || !source;
        delete model.free;
        if (shouldClear) {
          setNoPublicPrice(model, nowIso, true);
          reports.push({ provider: provider.name, model: model.id, action: 'modelscope-magicube-no-source-price', reason: '清除通用/无来源报价与通用免费标记；按魔粒计费，保留 legacy 日期隔离', before, after: { ...priceSnapshot(model), date: dateSnapshot(model), billingMode: provider.billingMode } });
        } else {
          model.priceStatus = 'modelscope-magicube';
          reports.push({ provider: provider.name, model: model.id, action: 'modelscope-billing-mode', reason: '统一魔粒计费；不作为通用免费模型，不把 legacy 日期升级为发布日期证据', before, after: { ...priceSnapshot(model), date: dateSnapshot(model), billingMode: provider.billingMode } });
        }
      }
    }

    const providerAfter = { billingMode: provider.billingMode ?? null, docsFrom: provider.docs?.from ?? null };
    if (JSON.stringify(providerBefore) !== JSON.stringify(providerAfter)) {
      changed = true;
      providerReports.push({ provider: provider.name, action: 'provider-migration', before: providerBefore, after: providerAfter });
    }
  }

  changed = changed || reports.some((r) => r.action !== 'keep');
  return {
    config,
    report: {
      schemaVersion: 2,
      mode: options.mode === 'apply' ? 'apply' : 'check',
      changed,
      providerChanges: providerReports,
      models: reports,
      summary: reports.reduce((acc, row) => {
        acc[row.action] = (acc[row.action] || 0) + 1;
        return acc;
      }, {}),
    },
  };
}

function parseArgs(argv) {
  let mode = null;
  let expectedSha256 = null;
  let file = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (MODES.has(arg)) {
      if (mode) throw new Error(`unsupported argument combination: ${mode} and ${arg}`);
      mode = arg;
    } else if (arg === '--expected-sha256') {
      if (expectedSha256) throw new Error('--expected-sha256 may be specified only once');
      expectedSha256 = argv[++i];
      if (!expectedSha256 || !/^[a-f0-9]{64}$/i.test(expectedSha256)) throw new Error('--expected-sha256 requires a 64-character SHA-256');
    } else if (arg === '--file') {
      if (file) throw new Error('--file may be specified only once');
      file = argv[++i];
      if (!file) throw new Error('--file requires a path');
    } else if (!arg.startsWith('-') && !file) {
      file = arg;
    } else {
      throw new Error(`unsupported argument: ${arg || '<empty>'}`);
    }
  }
  if (!mode) throw new Error('exactly one of --check or --apply is required');
  if (mode === '--apply' && !expectedSha256) throw new Error('--apply requires --expected-sha256');
  return { mode: mode.slice(2), expectedSha256: expectedSha256 ? expectedSha256.toLowerCase() : null, ...(file ? { file } : {}) };
}

function writeAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  const temp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, filePath);
  } catch (error) {
    if (fd != null) try { fs.closeSync(fd); } catch (_) {}
    try { fs.unlinkSync(temp); } catch (_) {}
    throw error;
  }
}

function createEncryptedBackup(configPath, raw, digest, now = new Date()) {
  const root = path.dirname(path.resolve(configPath));
  const source = path.basename(configPath);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const archiveDirectory = path.join(ROOT, 'archives', `config-pre-v2-${stamp}-${digest.slice(0, 12)}`);
  const plan = buildArchivePlan({ root, sources: [source], keyMode: 'dpapi-current-user' });
  const applied = applyArchive({
    root,
    sources: [source],
    keyMode: 'dpapi-current-user',
    archiveDirectory,
    expectedPlanHash: plan.planHash,
  });
  const verified = verifyArchive(archiveDirectory, { expectedArchiveHash: applied.archiveHash });
  if (!verified.valid) throw new Error('加密备份验证失败');
  return { archiveDirectory, planHash: plan.planHash, archiveHash: applied.archiveHash };
}

function run(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let args;
  try { args = parseArgs(argv); }
  catch (error) {
    stderr.write(`参数错误: ${error.message}\n`);
    return 2;
  }
  const configPath = args.file ? path.resolve(args.file) : (io.configPath || DEFAULT_CONFIG_PATH);
  const raw = fs.readFileSync(configPath);
  const digest = sha256(raw);
  if (args.expectedSha256 && args.expectedSha256 !== digest) {
    stderr.write(`SHA-256 不匹配: expected=${args.expectedSha256} actual=${digest}\n`);
    return 3;
  }
  let input;
  try { input = JSON.parse(raw.toString('utf8')); }
  catch (error) {
    stderr.write(`配置 JSON 无效: ${error.message}\n`);
    return 4;
  }
  const migrated = migrateConfig(input, { mode: args.mode, now: io.now });
  const report = { ...migrated.report, configPath, sha256: digest, archivePath: null, archiveSha256: null, written: false };
  if (args.mode === 'apply') {
    const latest = fs.readFileSync(configPath);
    if (sha256(latest) !== digest) {
      stderr.write(`写入前配置已变化，拒绝迁移: expected=${digest} actual=${sha256(latest)}\n`);
      return 5;
    }
    const output = Buffer.from(`${JSON.stringify(migrated.config, null, 2)}\n`, 'utf8');
    const backup = createEncryptedBackup(configPath, latest, digest, io.now instanceof Date ? io.now : new Date());
    atomicWriteFile(configPath, output);
    report.archivePath = backup.archiveDirectory;
    report.archiveSha256 = backup.archiveHash;
    report.written = true;
    report.outputSha256 = sha256(output);
  }
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

if (require.main === module) process.exitCode = run(process.argv.slice(2));

module.exports = {
  DEFAULT_CONFIG_PATH,
  sha256,
  migrateConfig,
  parseArgs,
  writeAtomic,
  createEncryptedBackup,
  run,
};
