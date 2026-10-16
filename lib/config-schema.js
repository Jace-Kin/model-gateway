'use strict';

const crypto = require('crypto');

const CONFIG_SCHEMA_VERSION = 2;

const DEFAULT_GATEWAY = Object.freeze({
  host: '127.0.0.1',
  port: 8787,
  apiKey: generateApiKey(),
  adminToken: generateAdminToken(),
  requestTimeoutMs: 120000,
  strategy: 'chain',
  weightedPool: 3,
  autoBanThreshold: 5,
  autoBanMinutes: 10,
  autoBanMinSamples: 10,       // 窗口错误率判据的最小样本量（低流量渠道不判，避免误熔断）
  autoBanErrorRate: 0.5,       // 窗口错误率阈值（0~1）
  allowRemoteAdmin: false,
  remoteConsoleEnabled: false,  // 是否允许非本机访问工作台（配合用户账户池使用）
  ipAllowlist: [],             // 远程准入：允许的 IP/CIDR（空=不限制，配合 trustedProxies 使用）
  trustedProxies: [],          // 可信反向代理网段；仅当直连来自这些网段才采信 X-Forwarded-For
  warnOnPlainRemote: true,     // 远程走明文 HTTP 时告警（强烈建议配 tls 或反向代理）
  rateLimit: { enabled: true, maxPerWindow: 600, windowSeconds: 60 }, // 单 IP 全局限流
  tls: { enabled: false, certFile: '', keyFile: '' }, // 原生 HTTPS（可选，也可用反向代理终止 TLS）
  userMaxFailures: 5,          // 用户连续登录失败次数上限（达阈值锁定）
  userLockMinutes: 15,         // 账户锁定时长
  streamIdleTimeoutMs: 120000,
  maxSameChainRetries: 2,      // 同模型内重试上限（重试=花费乘数，协议层无幂等键）
  retryBaseMs: 200,
  retryCapMs: 2000,
  retryMaxMs: 30000,
  modelSyncHours: 6,
  priceSyncHours: 1,
  autoSyncOnMiss: true,
  replay: false,
  cache: true,
  webhookUrl: '',
  maxRequestBytes: 20 * 1024 * 1024,
  maxResponseBytes: 32 * 1024 * 1024,
  maxErrorBytes: 1024 * 1024,
  maxReplayEntryBytes: 1024 * 1024,
  maxReplayTotalBytes: 32 * 1024 * 1024,
  maxSseLineBytes: 1024 * 1024,
  maxCacheEntryBytes: 2 * 1024 * 1024,
  otel: {
    enabled: false,
    endpoint: '',                // OTLP/HTTP JSON 端点，如 http://127.0.0.1:4318/v1/traces
    serviceName: 'model-gateway',
    headers: {},
  },
});

const WEAK_CREDENTIALS = new Set([
  'admin', 'admin-local', 'password', 'changeme', 'change-me', 'secret',
  'test', 'test-only', 'local', 'gateway', 'sk-local', 'sk-gateway-local-2026',
]);

function generateApiKey() {
  return `sk-gateway-${crypto.randomBytes(32).toString('hex')}`;
}

function generateAdminToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function generateCredential(kind = 'apiKey') {
  if (kind === 'apiKey' || kind === 'gateway') return generateApiKey();
  if (kind === 'adminToken' || kind === 'admin') return generateAdminToken();
  throw new TypeError(`未知凭据类型: ${kind}`);
}

function createSecureGatewayDefaults() {
  return {
    ...DEFAULT_GATEWAY,
    apiKey: generateApiKey(),
    adminToken: generateAdminToken(),
  };
}

function isWeakCredential(value) {
  if (typeof value !== 'string') return true;
  const credential = value.trim();
  if (!credential) return true;
  const lower = credential.toLowerCase();
  if (WEAK_CREDENTIALS.has(lower) || lower.startsWith('sk-gateway-local-')) return true;
  if (credential.length < 16) return true;
  if (/^(?:admin|password|secret|token|test|demo|local|changeme|change[-_]?me)/i.test(credential)) return true;
  if (new Set(credential).size <= 4) return true;
  return false;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function addError(errors, path, message) {
  errors.push(`${path}: ${message}`);
}

function addWarning(warnings, path, message) {
  warnings.push(`${path}: ${message}`);
}

function validateUrl(value, path, errors) {
  if (typeof value !== 'string' || !value.trim()) {
    addError(errors, path, '必须是非空 URL');
    return;
  }
  let parsed;
  try { parsed = new URL(value); } catch (_) {
    addError(errors, path, '必须是有效 URL');
    return;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) addError(errors, path, '只允许 http/https');
  if (parsed.username || parsed.password) addError(errors, path, '不得内嵌用户名或密码');
  if (parsed.hash) addError(errors, path, '不得包含 URL fragment');
}

function validateGateway(gateway, errors, warnings) {
  if (!isPlainObject(gateway)) {
    addError(errors, 'gateway', '必须是对象');
    return;
  }
  if (typeof gateway.host !== 'string' || !gateway.host.trim()) addError(errors, 'gateway.host', '必须是非空字符串');
  if (!Number.isInteger(gateway.port) || gateway.port < 1 || gateway.port > 65535) addError(errors, 'gateway.port', '必须是 1-65535 的整数');
  for (const key of ['requestTimeoutMs', 'streamIdleTimeoutMs']) {
    if (!Number.isInteger(gateway[key]) || gateway[key] <= 0) addError(errors, `gateway.${key}`, '必须是正整数');
  }
  if (!['chain', 'weighted'].includes(gateway.strategy)) addError(errors, 'gateway.strategy', '只允许 chain 或 weighted');
  for (const key of ['weightedPool', 'autoBanMinutes']) {
    if (!Number.isInteger(gateway[key]) || gateway[key] < 1) addError(errors, `gateway.${key}`, '必须是正整数');
  }
  if (!Number.isInteger(gateway.autoBanThreshold) || gateway.autoBanThreshold < 0) addError(errors, 'gateway.autoBanThreshold', '必须是非负整数');
  if (!Number.isInteger(gateway.autoBanMinSamples) || gateway.autoBanMinSamples < 0) addError(errors, 'gateway.autoBanMinSamples', '必须是非负整数');
  if (!Number.isFinite(gateway.autoBanErrorRate) || gateway.autoBanErrorRate <= 0 || gateway.autoBanErrorRate > 1) addError(errors, 'gateway.autoBanErrorRate', '必须落在 (0, 1]');
  for (const key of ['maxSameChainRetries', 'retryBaseMs', 'retryCapMs', 'retryMaxMs']) {
    if (!Number.isInteger(gateway[key]) || gateway[key] < 0) addError(errors, `gateway.${key}`, '必须是非负整数');
  }
  if (gateway.otel !== undefined) {
    if (!isPlainObject(gateway.otel)) addError(errors, 'gateway.otel', '必须是对象');
    else {
      if (typeof gateway.otel.enabled !== 'boolean') addError(errors, 'gateway.otel.enabled', '必须是布尔值');
      if (gateway.otel.enabled && !(typeof gateway.otel.endpoint === 'string' && gateway.otel.endpoint.trim())) {
        addError(errors, 'gateway.otel.endpoint', '启用 OTel 时必须提供 endpoint');
      }
    }
  }
  if (typeof gateway.allowRemoteAdmin !== 'boolean') addError(errors, 'gateway.allowRemoteAdmin', '必须是布尔值');
  if (typeof gateway.remoteConsoleEnabled !== 'boolean') addError(errors, 'gateway.remoteConsoleEnabled', '必须是布尔值');
  // 网络层防护
  for (const key of ['ipAllowlist', 'trustedProxies']) {
    if (!Array.isArray(gateway[key])) addError(errors, `gateway.${key}`, '必须是数组');
    else if (gateway[key].some((entry) => typeof entry !== 'string' || !entry.trim())) {
      addError(errors, `gateway.${key}`, '数组元素必须是非空字符串（IP 或 CIDR）');
    }
  }
  if (typeof gateway.warnOnPlainRemote !== 'boolean') addError(errors, 'gateway.warnOnPlainRemote', '必须是布尔值');
  if (gateway.rateLimit !== undefined) {
    if (!isPlainObject(gateway.rateLimit)) addError(errors, 'gateway.rateLimit', '必须是对象');
    else {
      if (typeof gateway.rateLimit.enabled !== 'boolean') addError(errors, 'gateway.rateLimit.enabled', '必须是布尔值');
      for (const key of ['maxPerWindow', 'windowSeconds']) {
        if (!Number.isInteger(gateway.rateLimit[key]) || gateway.rateLimit[key] < 1) {
          addError(errors, `gateway.rateLimit.${key}`, '必须是正整数');
        }
      }
    }
  }
  if (gateway.tls !== undefined) {
    if (!isPlainObject(gateway.tls)) addError(errors, 'gateway.tls', '必须是对象');
    else {
      if (typeof gateway.tls.enabled !== 'boolean') addError(errors, 'gateway.tls.enabled', '必须是布尔值');
      for (const key of ['certFile', 'keyFile']) {
        if (gateway.tls[key] != null && typeof gateway.tls[key] !== 'string') addError(errors, `gateway.tls.${key}`, '必须是字符串路径');
      }
      if (gateway.tls.enabled && !(gateway.tls.certFile || gateway.tls.cert) || gateway.tls.enabled && !(gateway.tls.keyFile || gateway.tls.key)) {
        addWarning(warnings, 'gateway.tls', '已启用 TLS 但未配置 cert/keyFile，网关将回退到 HTTP');
      }
    }
  }
  for (const key of ['userMaxFailures', 'userLockMinutes']) {
    if (!Number.isInteger(gateway[key]) || gateway[key] < 1) addError(errors, `gateway.${key}`, '必须是正整数');
  }
  for (const key of ['modelSyncHours', 'priceSyncHours']) {
    if (!Number.isFinite(gateway[key]) || gateway[key] < 0.5 || gateway[key] > 24 * 30) addError(errors, `gateway.${key}`, '必须在 0.5~720 小时');
  }
  for (const key of ['autoSyncOnMiss', 'replay', 'cache']) {
    if (typeof gateway[key] !== 'boolean') addError(errors, `gateway.${key}`, '必须是布尔值');
  }
  for (const key of ['maxRequestBytes', 'maxResponseBytes', 'maxErrorBytes', 'maxReplayEntryBytes', 'maxReplayTotalBytes', 'maxSseLineBytes', 'maxCacheEntryBytes']) {
    if (!Number.isInteger(gateway[key]) || gateway[key] < 1024) addError(errors, `gateway.${key}`, '必须是不小于 1024 的整数');
  }
  if (gateway.webhookUrl) validateUrl(gateway.webhookUrl, 'gateway.webhookUrl', errors);
  if (typeof gateway.apiKey !== 'string' || !gateway.apiKey.trim()) addError(errors, 'gateway.apiKey', '必须是非空字符串');
  else if (isWeakCredential(gateway.apiKey)) addWarning(warnings, 'gateway.apiKey', '检测到弱凭据或低熵凭据');
  if (typeof gateway.adminToken !== 'string' || !gateway.adminToken.trim()) addError(errors, 'gateway.adminToken', '必须是非空字符串');
  else if (isWeakCredential(gateway.adminToken)) addWarning(warnings, 'gateway.adminToken', '检测到弱凭据或低熵凭据');
}

function validateModel(model, path, errors) {
  if (!isPlainObject(model)) {
    addError(errors, path, '必须是对象');
    return;
  }
  if (typeof model.id !== 'string' || !model.id.trim()) addError(errors, `${path}.id`, '必须是非空字符串');
  if (model.type != null && typeof model.type !== 'string') addError(errors, `${path}.type`, '必须是字符串');
  for (const key of ['context', 'output']) {
    if (model[key] != null && (!Number.isInteger(model[key]) || model[key] <= 0)) addError(errors, `${path}.${key}`, '必须是正整数或 null');
  }
  for (const key of ['priceIn', 'priceOut']) {
    if (model[key] != null && (!Number.isFinite(model[key]) || model[key] < 0)) addError(errors, `${path}.${key}`, '必须是非负数或 null');
  }
}

function validateProvider(provider, path, errors) {
  if (!isPlainObject(provider)) {
    addError(errors, path, '必须是对象');
    return;
  }
  if (typeof provider.name !== 'string' || !provider.name.trim()) addError(errors, `${path}.name`, '必须是非空字符串');
  validateUrl(provider.baseURL, `${path}.baseURL`, errors);
  if (provider.enabled != null && typeof provider.enabled !== 'boolean') addError(errors, `${path}.enabled`, '必须是布尔值');
  if (!Number.isFinite(provider.weight) || provider.weight <= 0) addError(errors, `${path}.weight`, '必须是正数');
  if (!Array.isArray(provider.models)) addError(errors, `${path}.models`, '必须是数组');
  else {
    const ids = new Set();
    provider.models.forEach((model, index) => {
      validateModel(model, `${path}.models[${index}]`, errors);
      if (isPlainObject(model) && typeof model.id === 'string') {
        if (ids.has(model.id)) addError(errors, `${path}.models[${index}].id`, '模型 ID 重复');
        ids.add(model.id);
      }
    });
  }
  if (provider.docs?.from && provider.docs.from !== 'self' && provider.docs.from !== provider.name) addError(errors, `${path}.docs.from`, '禁止跨渠道借用价格或免费状态');
  for (const key of ['dailyLimit', 'minIntervalMs', 'tpmLimit', 'tpdLimit', 'maxConcurrent']) {
    if (provider[key] != null && (!Number.isFinite(provider[key]) || provider[key] < 0)) addError(errors, `${path}.${key}`, '必须是非负有限数或 null');
  }
  if (provider.apiKey != null && typeof provider.apiKey !== 'string') addError(errors, `${path}.apiKey`, '必须是字符串或 null');
  if (provider.keys != null && (!Array.isArray(provider.keys) || provider.keys.some((key) => typeof key !== 'string' || !key.trim()))) {
    addError(errors, `${path}.keys`, '必须是非空字符串组成的数组');
  }
}

function validateToken(token, path, errors) {
  if (!isPlainObject(token)) {
    addError(errors, path, '必须是对象');
    return;
  }
  if (typeof token.id !== 'string' || !token.id.trim()) addError(errors, `${path}.id`, '必须是非空字符串');
  if (typeof token.key !== 'string' || !token.key.trim()) addError(errors, `${path}.key`, '必须是非空字符串');
  if (token.name != null && typeof token.name !== 'string') addError(errors, `${path}.name`, '必须是字符串');
  if (token.enabled != null && typeof token.enabled !== 'boolean') addError(errors, `${path}.enabled`, '必须是布尔值');
  for (const key of ['quotaLimit', 'rpm']) {
    if (token[key] != null && (!Number.isFinite(token[key]) || token[key] < 0)) addError(errors, `${path}.${key}`, '必须是非负数或 null');
  }
  if (token.allowedModels != null && (!Array.isArray(token.allowedModels) || token.allowedModels.some((id) => typeof id !== 'string' || !id.trim()))) {
    addError(errors, `${path}.allowedModels`, '必须是非空字符串组成的数组');
  }
  if (token.quotaType != null && !['', 'requests', 'tokens', 'usd'].includes(token.quotaType)) addError(errors, `${path}.quotaType`, '只允许 requests、tokens、usd 或 null');
  if (token.expiresAt != null && !(Number.isFinite(token.expiresAt) || (typeof token.expiresAt === 'string' && token.expiresAt.trim() && Number.isFinite(Date.parse(token.expiresAt))))) {
    addError(errors, `${path}.expiresAt`, '必须是有效日期或 null');
  }
}

function validateRouteGroup(group, path, errors) {
  if (!isPlainObject(group)) {
    addError(errors, path, '必须是对象');
    return;
  }
  if (typeof group.id !== 'string' || !group.id.trim()) addError(errors, `${path}.id`, '必须是非空字符串');
  if (typeof group.name !== 'string' || !group.name.trim()) addError(errors, `${path}.name`, '必须是非空字符串');
  if (!Array.isArray(group.models) || group.models.some((id) => typeof id !== 'string' || !id.trim())) addError(errors, `${path}.models`, '必须是非空字符串组成的数组');
  for (const key of ['active', 'smart']) {
    if (group[key] != null && typeof group[key] !== 'boolean') addError(errors, `${path}.${key}`, '必须是布尔值');
  }
  if (group.keysByProvider != null) {
    if (!isPlainObject(group.keysByProvider)) addError(errors, `${path}.keysByProvider`, '必须是对象');
    else {
      for (const [provider, keys] of Object.entries(group.keysByProvider)) {
        if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string' || !key.trim())) {
          addError(errors, `${path}.keysByProvider.${provider}`, '必须是非空字符串组成的数组');
        }
      }
    }
  }
}

// 人工活动条目（config.promotions 数组元素）。
function validatePromotion(promo, path, errors) {
  if (!isPlainObject(promo)) {
    addError(errors, path, '必须是对象');
    return;
  }
  if (typeof promo.id !== 'string' || !promo.id.trim()) addError(errors, `${path}.id`, '必须是非空字符串');
  if (promo.type != null && !['free', 'discount', 'coupon', 'other'].includes(promo.type)) {
    addError(errors, `${path}.type`, '只允许 free、discount、coupon、other 或 null');
  }
  if (promo.title != null && typeof promo.title !== 'string') addError(errors, `${path}.title`, '必须是字符串');
  for (const key of ['provider', 'model', 'description']) {
    if (promo[key] != null && typeof promo[key] !== 'string') addError(errors, `${path}.${key}`, '必须是字符串或 null');
  }
  if (promo.discountPct != null && (!Number.isFinite(promo.discountPct) || promo.discountPct < 0 || promo.discountPct > 100)) {
    addError(errors, `${path}.discountPct`, '必须是 0~100 的数字或 null');
  }
  for (const key of ['startAt', 'endAt', 'createdAt', 'updatedAt']) {
    if (promo[key] != null && !(typeof promo[key] === 'string' && promo[key].trim() && Number.isFinite(Date.parse(promo[key])))) {
      addError(errors, `${path}.${key}`, '必须是有效日期字符串或 null');
    }
  }
  if (promo.sourceURL != null && !/^https?:\/\//i.test(String(promo.sourceURL))) {
    addError(errors, `${path}.sourceURL`, '必须是 http(s) URL 或 null');
  }
  if (promo.enabled != null && typeof promo.enabled !== 'boolean') addError(errors, `${path}.enabled`, '必须是布尔值');
}

function inspectConfig(config) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(config)) return { valid: false, errors: ['$: 配置必须是对象'], warnings };
  if (config.schemaVersion !== CONFIG_SCHEMA_VERSION) addError(errors, 'schemaVersion', `必须等于 ${CONFIG_SCHEMA_VERSION}`);
  validateGateway(config.gateway, errors, warnings);
  for (const key of ['providers', 'tokens', 'routeGroups', 'promotions']) {
    if (config[key] != null && !Array.isArray(config[key])) addError(errors, key, '必须是数组');
  }
  for (const key of ['chains', 'aliases']) {
    if (!isPlainObject(config[key])) addError(errors, key, '必须是对象');
  }

  if (Array.isArray(config.promotions)) {
    const ids = new Set();
    config.promotions.forEach((promo, index) => {
      validatePromotion(promo, `promotions[${index}]`, errors);
      if (isPlainObject(promo) && typeof promo.id === 'string') {
        if (ids.has(promo.id)) addError(errors, `promotions[${index}].id`, '活动 ID 重复');
        ids.add(promo.id);
      }
    });
  }

  if (Array.isArray(config.providers)) {
    const names = new Set();
    config.providers.forEach((provider, index) => {
      validateProvider(provider, `providers[${index}]`, errors);
      if (isPlainObject(provider) && typeof provider.name === 'string') {
        if (names.has(provider.name)) addError(errors, `providers[${index}].name`, '供应商名称重复');
        names.add(provider.name);
      }
    });
  }
  if (Array.isArray(config.tokens)) {
    const ids = new Set();
    const keys = new Set();
    config.tokens.forEach((token, index) => {
      validateToken(token, `tokens[${index}]`, errors);
      if (isPlainObject(token)) {
        if (ids.has(token.id)) addError(errors, `tokens[${index}].id`, '令牌 ID 重复');
        if (keys.has(token.key)) addError(errors, `tokens[${index}].key`, '令牌密钥重复');
        ids.add(token.id);
        keys.add(token.key);
      }
    });
  }
  if (Array.isArray(config.routeGroups)) {
    const ids = new Set();
    let activeGroups = 0;
    config.routeGroups.forEach((group, index) => {
      validateRouteGroup(group, `routeGroups[${index}]`, errors);
      if (isPlainObject(group) && typeof group.id === 'string') {
        if (ids.has(group.id)) addError(errors, `routeGroups[${index}].id`, '路由组 ID 重复');
        ids.add(group.id);
      }
      if (group?.active === true) activeGroups += 1;
    });
    if (activeGroups > 1) addError(errors, 'routeGroups', '最多只能启用一个路由组');
  }
  return { valid: errors.length === 0, errors, warnings };
}

class ConfigValidationError extends Error {
  constructor(result) {
    super(`配置校验失败:\n- ${result.errors.join('\n- ')}`);
    this.name = 'ConfigValidationError';
    this.errors = result.errors;
    this.warnings = result.warnings;
  }
}

function validateConfig(config, { strict = true } = {}) {
  const result = inspectConfig(config);
  if (strict && !result.valid) throw new ConfigValidationError(result);
  return result;
}

function assertValidConfig(config) {
  return validateConfig(config, { strict: true });
}

function findWeakCredentials(config) {
  const gateway = config?.gateway;
  const found = [];
  if (gateway && typeof gateway.apiKey === 'string' && isWeakCredential(gateway.apiKey)) found.push({ path: 'gateway.apiKey', value: gateway.apiKey });
  if (gateway && typeof gateway.adminToken === 'string' && isWeakCredential(gateway.adminToken)) found.push({ path: 'gateway.adminToken', value: gateway.adminToken });
  return found;
}

function detectWeakCredentials(config) {
  return findWeakCredentials(config).map((entry) => entry.path);
}

function hasWeakCredentials(config) {
  return findWeakCredentials(config).length > 0;
}

module.exports = {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_GATEWAY,
  WEAK_CREDENTIALS,
  ConfigValidationError,
  generateApiKey,
  generateAdminToken,
  generateCredential,
  createSecureGatewayDefaults,
  isWeakCredential,
  findWeakCredentials,
  detectWeakCredentials,
  hasWeakCredentials,
  inspectConfig,
  validateConfig,
  assertValidConfig,
};
