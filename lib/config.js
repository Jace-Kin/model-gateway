'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { atomicWriteFile, atomicWriteJson, sha256File } = require('./atomic-file');
const { normalizeReleaseMetadata } = require('./release-date');
const {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_GATEWAY,
  createSecureGatewayDefaults,
  inspectConfig,
  validateConfig,
  assertValidConfig,
  generateApiKey,
  generateAdminToken,
  generateCredential,
  isWeakCredential,
  findWeakCredentials,
  detectWeakCredentials,
  hasWeakCredentials,
} = require('./config-schema');

const CONFIG_PATH = process.env.MODEL_GATEWAY_CONFIG_PATH
  ? path.resolve(process.env.MODEL_GATEWAY_CONFIG_PATH)
  : path.join(__dirname, '..', 'config.json');
const SECTIONS = ['schemaVersion', 'gateway', 'providers', 'chains', 'tokens', 'aliases', 'routeGroups', 'promotions', 'modelIndexStamp'];
// 派生记账字段：不参与业务决策、体积大，拆分到 sidecar 以瘦身核心配置。
// 网关运行期仍以合并后的完整模型为准；sidecar 丢失只损失新鲜度记账，不影响服务。
const DERIVED_MODEL_FIELDS = ['priceEvidence', 'metadataEvidence'];
const DERIVED_SCHEMA_VERSION = 1;

function derivedSidecarPath(resolvedPath) {
  return resolvedPath.replace(/\.json$/i, '') + '.derived.json';
}

function sectionSnap(cfg) {
  const out = {};
  for (const section of SECTIONS) out[section] = JSON.stringify(cfg[section] ?? null);
  return out;
}

function derivedKey(providerName, modelId) {
  return `${providerName}/${modelId}`;
}

function splitDerived(cfg) {
  const core = JSON.parse(JSON.stringify(cfg));
  const models = {};
  for (const provider of core.providers || []) {
    for (const model of provider.models || []) {
      const entry = {};
      let has = false;
      for (const field of DERIVED_MODEL_FIELDS) {
        if (model[field] != null) { entry[field] = model[field]; has = true; delete model[field]; }
      }
      if (has) models[derivedKey(provider.name, model.id)] = entry;
    }
  }
  return {
    core,
    derived: { schemaVersion: DERIVED_SCHEMA_VERSION, generatedAt: new Date().toISOString(), models },
  };
}

function stripDerived(cfg) {
  return splitDerived(cfg).core;
}

function mergeDerived(cfg, envelope) {
  const table = envelope && typeof envelope === 'object' && envelope.models ? envelope.models : null;
  if (!table) return cfg;
  for (const provider of cfg.providers || []) {
    for (const model of provider.models || []) {
      const entry = table[derivedKey(provider.name, model.id)];
      if (!entry) continue;
      for (const field of DERIVED_MODEL_FIELDS) {
        if (entry[field] != null) model[field] = entry[field];
      }
    }
  }
  return cfg;
}

function normalizeConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('配置必须是对象');
  const cfg = input;
  cfg.schemaVersion = CONFIG_SCHEMA_VERSION;

  const secureDefaults = createSecureGatewayDefaults();
  if (cfg.gateway == null) cfg.gateway = {};
  if (cfg.gateway && typeof cfg.gateway === 'object' && !Array.isArray(cfg.gateway)) {
    cfg.gateway = Object.assign(secureDefaults, cfg.gateway);
    if (typeof cfg.gateway.apiKey !== 'string' || !cfg.gateway.apiKey.trim()) cfg.gateway.apiKey = secureDefaults.apiKey;
    if (typeof cfg.gateway.adminToken !== 'string' || !cfg.gateway.adminToken.trim()) cfg.gateway.adminToken = secureDefaults.adminToken;
  }
  if (cfg.providers == null) cfg.providers = [];
  if (cfg.chains == null) cfg.chains = {};
  if (cfg.tokens == null) cfg.tokens = [];
  if (cfg.aliases == null) cfg.aliases = {};
  if (cfg.routeGroups == null) cfg.routeGroups = [];
  if (cfg.promotions == null) cfg.promotions = [];

  if (Array.isArray(cfg.providers)) {
    for (const provider of cfg.providers) {
      if (!provider || typeof provider !== 'object' || Array.isArray(provider)) continue;
      if (provider.weight == null) provider.weight = 1;
      if (provider.autoBan !== false) provider.autoBan = true;
      const keys = [provider.apiKey, ...(Array.isArray(provider.keys) ? provider.keys : [])].filter(Boolean);
      provider.keys = [...new Set(keys)];
      if (Array.isArray(provider.models)) {
        for (const model of provider.models) normalizeReleaseMetadata(model);
      }
    }
  }
  return cfg;
}

function createConfigStore(filePath = CONFIG_PATH) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('配置路径必须是非空字符串');
  const resolvedPath = path.resolve(filePath);
  const sidecarPath = derivedSidecarPath(resolvedPath);
  let lastLoadedRaw = null;
  let lastWrittenRaw = null;
  let sectionFingerprints = {};
  let currentConfig = null;

  function readDerived() {
    try { return JSON.parse(fs.readFileSync(sidecarPath, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      // sidecar 损坏时按“无派生记账”降级：网关可用，下次同步会重建。
      return null;
    }
  }

  function load() {
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    const coreCfg = normalizeConfig(JSON.parse(raw));
    const cfg = mergeDerived(coreCfg, readDerived());
    assertValidConfig(cfg);
    lastLoadedRaw = raw;
    lastWrittenRaw = null;
    sectionFingerprints = sectionSnap(coreCfg);
    currentConfig = cfg;
    return cfg;
  }

  function save(cfg) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new TypeError('配置必须是对象');
    normalizeConfig(cfg);

    // 外部编辑检测在“去派生”的核心视图上进行，保证与磁盘内容同形可比。
    const coreView = stripDerived(cfg);
    const derivedBeforeMerge = splitDerived(cfg).derived;
    let diskRaw = null;
    try { diskRaw = fs.readFileSync(resolvedPath, 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const externalChanged = diskRaw != null && diskRaw !== lastLoadedRaw && diskRaw !== lastWrittenRaw;
    if (externalChanged) {
      let diskConfig;
      try { diskConfig = JSON.parse(diskRaw); }
      catch (error) {
        const wrapped = new Error(`检测到 ${resolvedPath} 被外部修改，但磁盘 JSON 无法解析；已拒绝覆盖: ${error.message}`);
        wrapped.code = 'CONFIG_EXTERNAL_PARSE_ERROR';
        throw wrapped;
      }
      const memorySnapshot = sectionSnap(coreView);
      const merged = [];
      for (const section of SECTIONS) {
        if (memorySnapshot[section] !== sectionFingerprints[section]) continue;
        if (JSON.stringify(diskConfig[section] ?? null) !== sectionFingerprints[section]) {
          cfg[section] = diskConfig[section] ?? cfg[section];
          merged.push(section);
        }
      }
      // 磁盘 providers 是去派生的核心形态；把合并前捕获的内存派生记账按 id 贴回去。
      if (merged.includes('providers')) mergeDerived(cfg, derivedBeforeMerge);
      if (merged.length) console.error(`[config] 检测到配置被外部修改，已合并保留段: ${merged.join(', ')}`);
    }

    normalizeConfig(cfg);
    assertValidConfig(cfg);
    const { core, derived } = splitDerived(cfg);
    atomicWriteJson(resolvedPath, core, { windowsAcl: true });
    // sidecar 仅含来源/时间等记账，无凭据；不启用受限 ACL 以控制写入开销。
    atomicWriteJson(sidecarPath, derived);
    const written = fs.readFileSync(resolvedPath, 'utf8');
    lastWrittenRaw = written;
    lastLoadedRaw = written;
    sectionFingerprints = sectionSnap(core);
    currentConfig = cfg;
    return cfg;
  }

  return {
    path: resolvedPath,
    load,
    save,
    getSecurityAssessment: () => (currentConfig ? inspectConfig(currentConfig) : { valid: false, errors: ['配置尚未加载'], warnings: [] }),
    getFingerprints: () => ({ ...sectionFingerprints }),
    // 最近一次成功写入的原始文本哈希（save 内部已读回，调用方无需再读盘）。
    getLastWrittenHash: () => (lastWrittenRaw ? crypto.createHash('sha256').update(lastWrittenRaw).digest('hex') : null),
  };
}

const defaultStore = createConfigStore(CONFIG_PATH);

function getConfigLastWrittenHash() {
  return defaultStore.getLastWrittenHash();
}

function loadConfig(filePath) {
  return (filePath ? createConfigStore(filePath) : defaultStore).load();
}

function saveConfig(cfg, filePath) {
  return (filePath ? createConfigStore(filePath) : defaultStore).save(cfg);
}

function mergeConfigSave(cfg, patch) {
  if (!cfg || typeof cfg !== 'object' || !patch || typeof patch !== 'object') throw new TypeError('配置与 patch 必须是对象');
  if (patch.gateway && typeof patch.gateway === 'object' && !Array.isArray(patch.gateway)) {
    cfg.gateway = Object.assign({}, cfg.gateway, patch.gateway);
  }
  if (Array.isArray(patch.providers)) {
    if (!Array.isArray(cfg.providers)) cfg.providers = [];
    for (const nextProvider of patch.providers) {
      if (!nextProvider || !nextProvider.name) continue;
      const current = cfg.providers.find((provider) => provider && provider.name === nextProvider.name);
      if (current) {
        const apiKey = (nextProvider.apiKey && String(nextProvider.apiKey).trim()) ? nextProvider.apiKey : current.apiKey;
        Object.assign(current, nextProvider, { apiKey });
        if (current.weight == null) current.weight = 1;
      } else {
        cfg.providers.push(Object.assign({ weight: 1 }, nextProvider));
      }
    }
  }
  if (patch.chains && typeof patch.chains === 'object' && !Array.isArray(patch.chains)) cfg.chains = patch.chains;
  if (Array.isArray(patch.tokens)) cfg.tokens = patch.tokens;
  if (patch.aliases && typeof patch.aliases === 'object' && !Array.isArray(patch.aliases)) cfg.aliases = patch.aliases;
  if (Array.isArray(patch.routeGroups)) cfg.routeGroups = patch.routeGroups;
  if (Array.isArray(patch.promotions)) cfg.promotions = patch.promotions;
  cfg.schemaVersion = CONFIG_SCHEMA_VERSION;
  return cfg;
}

function buildModelIndex(cfg) {
  const byQualified = new Map();
  const byPlain = new Map();
  for (const provider of cfg.providers) {
    if (!provider.enabled) continue;
    for (const model of provider.models || []) {
      const qualified = `${provider.name}/${model.id}`;
      const entry = { provider, model, qualifiedId: qualified, free: isFreeModel(model), type: model.type || 'chat' };
      byQualified.set(qualified, entry);
      if (!byPlain.has(model.id)) byPlain.set(model.id, entry);
    }
  }
  return { byQualified, byPlain };
}

const FREE_PATTERNS = [
  /:free$/i,
  /-free$/i,
  /^glm-4\.7-flash/i,
  /^glm-4\.6v-flash/i,
  /^sensenova-6\.8-flash-lite/i,
  /^agnes-2\.5-flash/i,
  /^gemma-/i,
];

function isFreeModel(model) {
  if (!model || typeof model !== 'object') return false;
  if (model.promoFree) return true;
  if (model.free === true) return true;
  if (model.free === false) return false;
  return typeof model.id === 'string' && FREE_PATTERNS.some((pattern) => pattern.test(model.id));
}

module.exports = {
  loadConfig,
  saveConfig,
  createConfigStore,
  mergeConfigSave,
  buildModelIndex,
  isFreeModel,
  normalizeConfig,
  splitDerived,
  stripDerived,
  mergeDerived,
  derivedSidecarPath,
  DERIVED_MODEL_FIELDS,
  inspectConfig,
  validateConfig,
  assertValidConfig,
  generateApiKey,
  generateAdminToken,
  generateCredential,
  isWeakCredential,
  findWeakCredentials,
  detectWeakCredentials,
  hasWeakCredentials,
  getConfigLastWrittenHash,
  CONFIG_PATH,
  CONFIG_SCHEMA_VERSION,
  DEFAULT_GATEWAY,
  createSecureGatewayDefaults,
};
