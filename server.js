'use strict';
/**
 * model-gateway — 多供应商大模型统一网关
 *
 * 功能：
 *   1. 统一 OpenAI 兼容 API（/v1/models、/v1/chat/completions、/v1/embeddings）
 *   2. 智能路由（特色）：model=auto 按关键词识别任务类型，走对应模型优先级链路
 *   3. 动态降级：上游 429/403/5xx/超时 → 自动切换链路下一个模型（对调用方透明）
 *   4. 配额监控：按日计数 + 落盘（state.json），供应商日限额耗尽自动跳过
 *   5. 自动禁用：连续失败 N 次的供应商自动禁用一段时间，到期自动恢复尝试
 *   6. 令牌管理：可发放多个网关子密钥（额度/过期/模型范围/RPM 限流）
 *   7. 用量统计：请求日志、token 用量（含流式）、数据看板
 *   8. 负载分流：weighted 策略按供应商权重在链路头部随机分流
 *   9. 免费模型识别：config 标记 + :free 后缀 + 已知免费模式
 *  10. Web 管理台：http://localhost:8787/admin（看板/渠道/令牌/日志/链路/设置）
 *
 * 启动：node server.js   （零依赖，Node >= 18）
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PACKAGE_VERSION = require('./package.json').version;

// 价格快照新鲜度（工作台过期提示）。三个 JSON 文件只在文件 mtime 变化时重读，
// 避免 /admin/api/state 每次轮询都做同步磁盘 IO + JSON.parse。
const PRICING_SNAPSHOT_FILES = [
  ['bigmodel', 'lib/bigmodel-pricing.json'],
  ['bailian', 'lib/bailian-pricing.json'],
  ['agnes', 'lib/agnes-pricing.json'],
];
// catalog 投影的短 TTL 缓存：2600+ 模型每次投影约 280ms，避免高频请求重复 CPU。
const CATALOG_CACHE_TTL_MS = 5000;
const catalogProjectionCache = { at: 0, data: null };
// 活动中心投影只扫描促销字段（量级小），但同样用短 TTL 缓存避免每次打开活动页重算。
const PROMOTIONS_CACHE_TTL_MS = 5000;
const promotionsProjectionCache = { at: 0, data: null };
const pricingSnapshotCache = new Map(); // chan -> { mtimeMs, value }
function pricingSnapshotAge() {
  const out = {};
  const now = Date.now();
  for (const [chan, file] of PRICING_SNAPSHOT_FILES) {
    const full = path.join(__dirname, file);
    try {
      const st = fs.statSync(full);
      const cached = pricingSnapshotCache.get(chan);
      if (cached && cached.mtimeMs === st.mtimeMs) { out[chan] = cached.value; continue; }
      const j = JSON.parse(fs.readFileSync(full, 'utf8'));
      const value = j.fetchedAt ? Math.floor((now - Date.parse(j.fetchedAt)) / 86400000) : null;
      pricingSnapshotCache.set(chan, { mtimeMs: st.mtimeMs, value });
      out[chan] = value;
    } catch (_) { out[chan] = null; }
  }
  return out;
}
const { pipeline } = require('stream');

const { loadConfig, saveConfig, mergeConfigSave, buildModelIndex, isFreeModel, generateApiKey, generateAdminToken, hasWeakCredentials, getConfigLastWrittenHash, CONFIG_PATH } = require('./lib/config');
const { findWeakCredentials } = require('./lib/config-schema');
const quota = require('./lib/quota');
const tokensLib = require('./lib/tokens');
const { detectTaskType, detectDifficulty, extractText, isVisionRequest, buildChain, weightedShuffle, buildEmbeddingChain } = require('./lib/router');
const { modelTierSmart, reorderGroupByCapability } = require('./lib/modelbench');
const { callUpstream, readErrorDetail, extractUsage, estimateTokens, tapSSEUsage, fetchModels, ensureIncludeUsage } = require('./lib/upstream');
const { createOtelExporter } = require('./lib/telemetry');
const usageLib = require('./lib/usage');
const metrics = require('./lib/metrics');
const notify = require('./lib/notify');

// ---------------- OTel 导出（默认关闭，配置后启用） ----------------
// 注意：此处不能用 cfg 初始化，cfg 在下方"全局状态"才加载；改用惰性 no-op 占位
let otel = createOtelExporter({ enabled: false });
function initOtel() {
  const t = (cfg.gateway.otel) || {};
  otel = createOtelExporter({
    endpoint: t.endpoint,
    headers: t.headers || {},
    serviceName: t.serviceName || 'model-gateway',
    enabled: !!(t.enabled && t.endpoint),
  });
}

// ---------------- resolved model 漂移检测 ----------------
// 价格治理的前提是"价格绑定模型"。若上游把请求模型静默换成更便宜的变体，
// 价格与账单立刻失真（学术侧称 shadow API）。记录 response.model 做零成本检测。
const driftEvents = [];   // 环形，最多 50 条
const DRIFT_MAX = 50;
function detectModelDrift(providerName, requestedModel, resolvedModel) {
  if (!resolvedModel || !requestedModel) return null;
  if (resolvedModel === requestedModel) return null;
  // 上游可能返回带前缀/带日期后缀的变体（gemini-3-5-pro-preview-11-2025 vs 3-5-pro）
  const norm = (s) => String(s).toLowerCase().replace(/^models\//, '').replace(/[-_]/g, '').replace(/preview[\d-]*$/, '').replace(/\d{8}$/, '');
  if (norm(resolvedModel) === norm(requestedModel)) return null;  // 仅前缀/日期差异，不算漂移
  const ev = {
    ts: Date.now(),
    provider: providerName,
    requested: requestedModel,
    resolved: resolvedModel,
  };
  driftEvents.unshift(ev);
  if (driftEvents.length > DRIFT_MAX) driftEvents.length = DRIFT_MAX;
  const p = cfg.providers.find((x) => x.name === providerName);
  if (p && p.alertOnModelDrift !== false) {
    notify.send('model_drift', `⚠️ 模型漂移：${providerName}`, `请求 ${requestedModel}，上游实际返回 ${resolvedModel}（价格治理可能失真）`, { key: `drift:${providerName}:${requestedModel}` });
  }
  log(`⚠️ 模型漂移 ${providerName}: 请求 ${requestedModel} → 实际 ${resolvedModel}`);
  return ev;
}
const { syncPrices } = require('./lib/pricesync');
const { makeReleaseMeta } = require('./lib/release-date');
const { validateChatPayload, validateEmbeddingPayload, validateAnthropicPayload } = require('./lib/validation');
const { createLogger } = require('./lib/logger');
const { atomicWriteJson } = require('./lib/atomic-file');
const {
  createAdminSessionManager,
  parseAdminSessionCookie,
  serializeAdminSessionCookie,
  clearAdminSessionCookie,
  assertCsrfRequest,
  sanitizeNextPath,
  createLoginRateLimiter,
  LoginRateLimitError,
} = require('./lib/admin-session');
const { createUserStore } = require('./lib/users');
const runtimeTracker = require('./lib/server/runtime-tracker');
const { createPersistenceHealth } = require('./lib/server/persistence-health');
const { createRuntimeSnapshot } = require('./lib/server/runtime-snapshot');
const { createSyncHealth } = require('./lib/server/sync-health');
const { createSyncCoordinator } = require('./lib/server/sync-coordinator');
const { buildCatalog } = require('./lib/server/catalog');
const { calcCostResult, calcCostUsd } = require('./lib/server/cost');
const { createReplayStore } = require('./lib/server/replay-store');
const { createResponseCache } = require('./lib/server/response-cache');
const { json, readBody: readRequestBody, readJsonBody, maskKey, safeEqual, isLocal } = require('./lib/server/http');
const { adminTokenFingerprint, listTokensForAdmin: projectTokensForAdmin, buildStats, mergeProviderModels, buildCostReport, buildProvidersState } = require('./lib/server/admin-projections');
const { buildPromotions, normalizeManualPromotion, validateManualPromotion } = require('./lib/server/promotions');
const { providerSemaphores } = require('./lib/concurrency');
const { ReservationCursor, globalSemaphore, providerLimiter } = require('./lib/concurrency');
const { planModelSync } = require('./lib/modelsync');
const launchFeed = require('./lib/model-launches').createLaunchFeed();

// 上新 feed 快照：后台按周期刷新，管理台请求只读缓存，绝不在轮询路径上等外部网络。
// 此前 /admin/api/state 每次冷读会串行抓 18 个渠道目录（约 9s），导致工作台每 5 分钟卡死。
const LAUNCH_REFRESH_MS = 5 * 60 * 1000;
const launchSnapshots = {
  recent: { newModels: [], directoryModels: [], launchProviders: [], launchCheckedAt: null },
  full: { newModels: [], directoryModels: [], launchProviders: [], launchCheckedAt: null },
};
let launchRefreshMeta = { refreshing: false, lastError: null, updatedAt: null };
let launchRefreshTimer = null;
let launchRefreshInFlight = false;

async function refreshLaunchSnapshots() {
  if (launchRefreshInFlight) return;
  launchRefreshInFlight = true;
  launchRefreshMeta.refreshing = true;
  try {
    // read() 按 provider 去重并缓存，recent/full 并发只触发一次网络读取
    const [recent, full] = await Promise.all([
      launchFeed.get(cfg.providers, { days: 7 }),
      launchFeed.get(cfg.providers, { days: 36500 }),
    ]);
    launchSnapshots.recent = recent;
    launchSnapshots.full = full;
    launchRefreshMeta.lastError = null;
    launchRefreshMeta.updatedAt = new Date().toISOString();
  } catch (_) {
    launchRefreshMeta.lastError = '上新目录刷新失败';
  } finally {
    launchRefreshMeta.refreshing = false;
    launchRefreshInFlight = false;
  }
}

function getLaunchSnapshot(kind) {
  return launchSnapshots[kind === 'full' ? 'full' : 'recent'];
}

function scheduleLaunchRefresh() {
  clearInterval(launchRefreshTimer);
  // 离线/测试模式下不抓外部目录，保持测试无网
  if (process.env.MODEL_GATEWAY_DISABLE_EXTERNAL === '1') return;
  launchRefreshTimer = setInterval(() => { refreshLaunchSnapshots().catch(() => {}); }, LAUNCH_REFRESH_MS).unref?.();
  // 启动后稍作延迟首刷，避免与模型/价格同步抢占启动带宽
  setTimeout(() => { refreshLaunchSnapshots().catch(() => {}); }, 5000).unref?.();
}

// ---------------- 全局状态 ----------------
let persistenceHealth = null;
let cfg = loadConfig();
let configGeneration = 1;
let configCacheReady = false;
let lastConfigHash = null;
if (hasWeakCredentials(cfg)) {
  if (process.env.MODEL_GATEWAY_API_KEY) cfg.gateway.apiKey = process.env.MODEL_GATEWAY_API_KEY;
  else if (hasWeakCredentials({ gateway: { apiKey: cfg.gateway.apiKey } })) cfg.gateway.apiKey = generateApiKey();
  if (process.env.MODEL_GATEWAY_ADMIN_TOKEN) cfg.gateway.adminToken = process.env.MODEL_GATEWAY_ADMIN_TOKEN;
  else if (hasWeakCredentials({ gateway: { adminToken: cfg.gateway.adminToken } })) cfg.gateway.adminToken = generateAdminToken();
  persistConfig();
  console.warn('[security] 已替换弱默认网关凭据；旧客户端需要更新主 Key，管理台需要新 Token。');
}
for (const provider of cfg.providers) {
  const envName = 'MODEL_GATEWAY_KEY_' + String(provider.name).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  if (process.env[envName]) {
    provider.apiKey = process.env[envName];
    provider.keys = [process.env[envName], ...(provider.keys || []).filter((key) => key !== process.env[envName])];
  }
}
let modelIndex = buildModelIndex(cfg);
initOtel();
const responseCache = createResponseCache({
  getConfig: () => cfg,
  getGeneration: () => configGeneration,
});
const replayStore = createReplayStore({ getConfig: () => cfg });
const listTokensForAdmin = () => projectTokensForAdmin(cfg.tokens, (id) => quota.getTokenUsage(id));
configCacheReady = true;
function persistConfig() {
  trackedAtomicWrite('config', () => saveConfig(cfg));
  // save 内部已读回文件，直接复用其哈希，避免再次同步读盘
  lastConfigHash = getConfigLastWrittenHash();
  if (configCacheReady) invalidateConfigCache();
  // 配置一旦保存，模型库/活动中心投影立即失效（否则 CRUD 后 5 秒内读到旧数据）
  catalogProjectionCache.data = null;
  catalogProjectionCache.at = 0;
  promotionsProjectionCache.data = null;
  promotionsProjectionCache.at = 0;
}
function invalidateConfigCache() {
  configGeneration++;
  if (!configCacheReady) return;
  responseCache.clear();
  requestCursor.reset();
}
// 启动自动备份 config.json（默认脱敏；完整备份仅迁移脚本显式生成）
function backupConfigOnce() {
  if (process.env.MODEL_GATEWAY_CONFIG_PATH) return;
  try {
    const dir = path.join(__dirname, 'backups');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    raw.gateway.apiKey = maskKey(raw.gateway.apiKey);
    raw.gateway.adminToken = maskKey(raw.gateway.adminToken);
    for (const provider of raw.providers || []) {
      provider.apiKey = provider.apiKey ? maskKey(provider.apiKey) : provider.apiKey;
      provider.keys = (provider.keys || []).map(maskKey);
      if (provider.oauth) {
        provider.oauth.accessToken = provider.oauth.accessToken ? '[REDACTED]' : provider.oauth.accessToken;
        provider.oauth.refreshToken = provider.oauth.refreshToken ? '[REDACTED]' : provider.oauth.refreshToken;
      }
    }
    for (const token of raw.tokens || []) token.key = maskKey(token.key);
    atomicWriteJson(path.join(dir, 'config-redacted-' + stamp + '.json'), raw);
    const files = fs.readdirSync(dir).filter((f) => f.startsWith('config-')).sort();
    while (files.length > 10) fs.unlinkSync(path.join(dir, files.shift()));
  } catch (_) {}
}
backupConfigOnce();
quota.loadState();

const logger = createLogger({ logPath: path.join(__dirname, 'gateway.log') });
persistenceHealth = {
  config: createPersistenceHealth(),
  state: createPersistenceHealth(),
  metrics: createPersistenceHealth(),
  logger: createPersistenceHealth(),
};
function trackedAtomicWrite(kind, writer) {
  if (!persistenceHealth) return writer();
  const health = persistenceHealth[kind];
  const startedAt = health.begin();
  try {
    const result = writer();
    health.recordSuccess({ startedAt });
    return result;
  } catch (error) {
    health.recordFailure(error, { startedAt });
    if (kind === 'config') {
      const details = Array.isArray(error.errors) ? error.errors.join('; ') : String(error.message || '');
      log(`⚠ config 持久化失败: ${error.code || error.name || 'Error'} ${error.syscall || ''} ${details}`);
    }
    throw error;
  }
}
function log(...args) { logger.info(...args); }
notify.configure(cfg.gateway.webhookUrl || '', log);

function capacityRuntimeSnapshot() {
  const providers = {};
  for (const [name, limiter] of providerSemaphores) providers[name] = limiter.snapshot();
  return { global: globalSemaphore.snapshot(), providers, reservation: requestCursor.snapshot() };
}
function oauthRuntimeSnapshot() {
  return cfg.providers.filter((provider) => provider.type === 'oauth').map((provider) => {
    const expiresAt = provider.oauth?.expiresAt || null;
    const expiresInMs = expiresAt ? Number(expiresAt) - Date.now() : null;
    return {
      provider: provider.name, kind: provider.oauth?.kind || provider.subKind || 'oauth',
      hasCredentials: !!(provider.oauth?.accessToken || provider.oauth?.refreshToken),
      expiresAt, expiresInMs,
      status: !expiresAt ? 'unknown' : expiresInMs <= 0 ? 'expired' : expiresInMs <= 5 * 60000 ? 'expiring' : 'ok',
      lastRefresh: provider.oauth?.lastRefresh || null,
    };
  });
}
// 供应商额度统计的 IANA 时区：优先 provider.quotaTimeZone，Google 默认太平洋时区，其余 UTC。
function providerQuotaTimeZone(provider, name = provider?.name) {
  return provider?.quotaTimeZone || (name === 'google' ? 'America/Los_Angeles' : 'UTC');
}

function providerHasCredentials(p) {
  const hasKey = !!(p.apiKey || (Array.isArray(p.keys) && p.keys.length));
  const hasOauth = p.type === 'oauth' && !!(p.oauth && (p.oauth.accessToken || p.oauth.refreshToken));
  return hasKey || hasOauth;
}
function providerRuntimeSnapshot() {
  return cfg.providers.filter((p) => p.enabled !== false).map((p) => {
    const hasCredentials = providerHasCredentials(p);
    const q = quota.getOfficialQuota(p.name);
    const ban = quota.getBan(p.name);
    const blocked = !!(ban && ban.blocked);
    const cooldownUntil = quota.getCooldown(p.name) || null;
    const result = q && q.result ? q.result : null;
    const quotaOk = result ? result.ok : null;
    const quotaSource = result ? (result.source || null) : null;
    // 额度探测的“信息性失败”（无公开额度接口 / 无套餐）不代表渠道故障，仅凭据问题才算真失败。
    const quotaHardFail = quotaOk === false && (quotaSource === 'key-invalid' || result.exhausted === true);
    let status = 'ok';
    if (!hasCredentials) status = 'no_credentials';
    else if (blocked) status = 'blocked';
    else if (cooldownUntil && cooldownUntil > Date.now()) status = 'cooling';
    else if (quotaHardFail) status = 'quota_error';
    return { provider: p.name, enabled: true, hasCredentials, status, blocked, cooldownUntil, quotaOk, quotaSource };
  });
}
function providersMissingCredentials() {
  return cfg.providers.filter((p) => p.enabled !== false && !providerHasCredentials(p)).map((p) => p.name);
}
const WATCHDOG_STATUS_PATH = path.join(__dirname, 'gateway.watchdog.status.json');
function watchdogRuntimeSnapshot() {
  try {
    const status = JSON.parse(fs.readFileSync(WATCHDOG_STATUS_PATH, 'utf8'));
    return {
      totalRestarts: Number(status.totalRestarts) || 0,
      recentRestarts: Number(status.recentRestarts) || 0,
      crashLoop: status.crashLoop === true,
      stable: status.stable !== false,
      backoffMs: Number(status.backoffMs) || 0,
      updatedAt: status.updatedAt || null,
    };
  } catch (_) {
    return { status: 'unavailable', totalRestarts: 0, recentRestarts: 0, crashLoop: false, stable: true, backoffMs: 0 };
  }
}
// 就绪只反映“能否对外服务”，不因个别可选渠道缺凭据而判定不可用。
function readinessReport() {
  const reasons = [];
  if (shuttingDown) reasons.push('shutting_down');
  const cfgHealth = persistenceHealth?.config?.snapshot?.();
  if (cfgHealth && (cfgHealth.status === 'error' || cfgHealth.status === 'failed' || cfgHealth.healthy === false)) {
    reasons.push('config_persistence_unhealthy');
  }
  const enabled = cfg.providers.filter((p) => p.enabled !== false);
  if (enabled.length > 0 && enabled.every((p) => !providerHasCredentials(p))) reasons.push('no_provider_credentials');
  const modelCount = enabled.reduce((n, p) => n + (p.models || []).length, 0);
  if (modelCount === 0) reasons.push('empty_model_catalog');
  return { ready: reasons.length === 0, reasons };
}
const runtimeSnapshot = createRuntimeSnapshot({
  runtime: () => ({ ...runtimeTracker.snapshot(), allFailed: false, stuck: (runtimeTracker.snapshot().oldest?.ageMs || 0) > (cfg.gateway.requestTimeoutMs + 30000) }),
  cache: () => responseCache.snapshot(),
  replay: () => replayStore.snapshot(),
  capacity: capacityRuntimeSnapshot,
  sync: () => structuredClone(syncHealth),
  oauth: oauthRuntimeSnapshot,
  provider: providerRuntimeSnapshot,
  watchdog: watchdogRuntimeSnapshot,
  persistence: () => ({
    config: persistenceHealth?.config.snapshot() || { status: 'unknown' },
    state: persistenceHealth?.state.snapshot() || { status: 'unknown' },
    metrics: persistenceHealth?.metrics.snapshot() || { status: 'unknown' }, logger: logger.health(),
  }),
  alerts: { stuckAfterMs: (cfg.gateway.requestTimeoutMs || 120000) + 30000, syncStaleAfterMs: 48 * 60 * 60 * 1000 },
});
// 供应商最小间隔控制（内存态）
const requestCursor = new ReservationCursor();
const syncHealth = createSyncHealth();

function reserveProviderRequest(providerName) {
  const p = cfg.providers.find((x) => x.name === providerName);
  const at = requestCursor.reserve(providerName, (p && p.minIntervalMs) || 0);
  const wait = Math.max(0, at - Date.now());
  return wait > 0 ? new Promise((r) => setTimeout(r, wait)) : Promise.resolve();
}

// 多 Key 池轮询：每次请求取当前指针位的 Key（及下一把备用）
const keyCursor = new Map();
function pickKeys(provider) {
  const pool = (provider.keys && provider.keys.length) ? provider.keys : [provider.apiKey].filter(Boolean);
  if (!pool.length) return [''];
  if (pool.length === 1) return [pool[0]];
  const i = keyCursor.get(provider.name) || 0;
  keyCursor.set(provider.name, i + 1);
  return [pool[i % pool.length], pool[(i + 1) % pool.length]];
}

// 模型别名解析：请求名 → 真实模型（最多 3 跳，防止别名成环）
function resolveAlias(spec) {
  let s = spec, hops = 0;
  while (s && cfg.aliases[s] && hops < 3) { s = cfg.aliases[s]; hops++; }
  return s;
}

// ---------------- auto 变体（auto:fast / auto:cheap / auto:offline） ----------------
const AUTO_VARIANTS = ['fast', 'cheap', 'offline'];
// 解析请求模型名：'auto:fast' → { modelSpec: 'auto', variant: 'fast' }；普通钉定/纯 auto → variant=null
function parseAutoSpec(rawSpec) {
  const s = rawSpec || 'auto';
  if (s.startsWith('auto:')) {
    const v = s.slice(5).toLowerCase();
    return AUTO_VARIANTS.includes(v) ? { modelSpec: 'auto', variant: v } : null;
  }
  return { modelSpec: s, variant: null };
}

// 变体调序（在健康分调序之后叠加，稳定排序保持组内相对顺序）
function applyAutoVariant(chain, variant) {
  if (variant === 'fast') {
    // 按 p50 延迟升序：最快的实测模型排最前，无样本的保持原相对顺序排后面
    return [...chain].sort((a, b) => {
      const ha = metrics.getHealth(a.qualifiedId), hb = metrics.getHealth(b.qualifiedId);
      return (ha ? ha.p50 : Infinity) - (hb ? hb.p50 : Infinity);
    });
  }
  if (variant === 'cheap') {
    // 免费模型优先
    return [...chain].sort((a, b) => (b.free === true ? 0 : 1) - (a.free === true ? 0 : 1));
  }
  if (variant === 'offline') {
    // 只走无按天免费日限的渠道（探测结果无 dailyCap / 无 perModel RPD）
    const safe = chain.filter((e) => isOfflineSafe(e.provider.name));
    return safe.length ? safe : chain;
  }
  return chain;
}
function isOfflineSafe(pname) {
  const r = quota.getOfficialQuota(pname)?.result;
  if (!r) return true;
  return r.dailyCap == null && r.perModel == null;
}

// 路由组 Key 池脱敏回显（GET /admin/api/route-groups 用）
function maskKeyMap(map) {
  if (!map || typeof map !== 'object') return undefined;
  const out = {};
  for (const [prov, keys] of Object.entries(map)) {
    out[prov] = (Array.isArray(keys) ? keys : []).map(maskKey);
  }
  return out;
}

const adminSessions = createAdminSessionManager();
const loginLimiter = createLoginRateLimiter();

// ---------------- 用户账户池 ----------------
// 口令哈希存 config.json 的 users 段（不落明文）；用户会话用独立指纹空间，
// 与管理员 Token 会话互不通用——两者即使拿到对方的 Cookie 也无法互认。
const userLimiter = createLoginRateLimiter();
const userStore = createUserStore({
  getUsers: () => (Array.isArray(cfg.users) ? cfg.users : []),
  setUsers: (users) => { cfg.users = users; persistConfig(); },
  // 阈值/锁定时长取自配置，运行时读取以便热重载后立即生效
  maxFailures: () => (Number(cfg.gateway.userMaxFailures) || 5),
  lockMinutes: () => (Number(cfg.gateway.userLockMinutes) || 15),
});
function userFingerprint(user) {
  // 绑定 用户ID + 密码哈希：改密或删除账户后旧会话立即失效
  return crypto.createHash('sha256').update(`user:${user.id}:${user.hash || ''}`).digest('hex');
}

// 鉴权：管理员（Token/会话）或账户池用户（用户会话）。返回主体信息供权限判断。
// 注意：会话认证有"滑动续期"副作用，故每条路径只认证一次，避免重复调用。
function authenticateAdmin(req) {
  const cookie = parseAdminSessionCookie(req.headers.cookie || '');
  const supplied = cookie ? { id: cookie.id, token: cookie.token } : null;
  if (supplied) {
    // 先按管理员指纹空间尝试
    const adminSession = adminSessions.authenticate(supplied, undefined, adminTokenFingerprint(cfg.gateway.adminToken));
    if (adminSession) return { ok: true, via: 'session', principal: 'admin', role: 'admin', session: adminSession };
    // 再按各用户指纹空间尝试（用候选指纹逐一比对，取命中的那个）
    for (const u of (Array.isArray(cfg.users) ? cfg.users : [])) {
      const userSession = adminSessions.authenticate(supplied, undefined, userFingerprint(u));
      if (userSession) {
        return { ok: true, via: 'user-session', principal: 'user', role: u.role === 'admin' ? 'admin' : 'user', user: { id: u.id, username: u.username }, session: userSession };
      }
    }
  }
  if (safeEqual(req.headers['x-admin-token'] || '', cfg.gateway.adminToken)) return { ok: true, via: 'token', principal: 'admin', role: 'admin' };
  return { ok: false };
}

// 会话被撤销的原因（用户被删除/禁用/改密/角色变更时记录），
// 用于登录页明确告知用户"为什么掉线"，而不是让它猜。
const revokedSessions = new Map();   // sessionId → { reason, at }
// 强制改密票据：登录成功但账号被标记 mustChangePassword 时签发，一次性消费后失效
const mustChangeTickets = new Map(); // ticket → { userId, username, at }
function markSessionRevoked(userId, reason) {
  for (const session of adminSessions.listByUserId(userId)) {
    revokedSessions.set(session.id, { reason, at: Date.now() });
  }
  // 兜底清理：只保留最近 200 条
  if (revokedSessions.size > 200) {
    const entries = [...revokedSessions.entries()].sort((a, b) => b[1].at - a[1].at);
    revokedSessions.clear();
    for (const [k, v] of entries.slice(0, 200)) revokedSessions.set(k, v);
  }
}
function takeRevokedReason(sessionId) {
  if (!sessionId) return null;
  const entry = revokedSessions.get(sessionId);
  if (!entry) return null;
  revokedSessions.delete(sessionId); // 一次性提示
  // 超过 10 分钟的不再提示，避免陈旧信息误导
  return Date.now() - entry.at < 10 * 60 * 1000 ? entry.reason : null;
}

// 取票据对应的用户名（供改密页展示）；票据无效或过期返回空串
function ticketUserName(ticket) {
  if (!ticket) return '';
  const entry = mustChangeTickets.get(ticket);
  if (!entry || Date.now() - entry.at > 10 * 60 * 1000) return '';
  return entry.username || '';
}
function checkAdmin(req) { return authenticateAdmin(req).ok; }
// 写操作仅限管理员角色（用户只读）
function requireAdminRole(req) {
  const auth = authenticateAdmin(req);
  if (!auth.ok) { const e = new Error('需要管理员登录'); e.statusCode = 401; throw e; }
  if (auth.role !== 'admin') { const e = new Error('该操作需要管理员权限'); e.statusCode = 403; throw e; }
  return auth;
}
function requireAdminMutation(req) {
  requireAdminRole(req);
  if (req.headers['x-admin-token']) return;
  try { assertCsrfRequest(req); }
  catch (error) { error.statusCode = 403; throw error; }
}

// 流式截断原因分类：截断的流在协议上与正常流无法区分，必须显式归因才能统计"被白嫖"的请求
function classifyTruncation(error) {
  const msg = String((error && error.message) || '');
  if (/客户端已(?:断开|取消)/.test(msg) || error?.name === 'AbortError') return 'client-abort';
  if (/流式空闲超过/.test(msg)) return 'idle-timeout';
  if (/PREMATURE_CLOSE|ECONNRESET|EPIPE|socket hang up/.test(msg)) return 'upstream-reset';
  if (/超过.*字节限制|超过.*限制/.test(msg)) return 'size-limit';
  return 'upstream-error';
}

// Retry-After 解析：支持秒数、HTTP-date/RFC3339、以及 retry-after-ms
// Anthropic 每次 429 都带 Retry-After；Google 是连续补充的令牌桶，盲切会打满限频窗口
function parseRetryAfter(headers) {
  if (!headers) return null;
  const ms = headers['retry-after-ms'] || headers['Retry-After-Ms'];
  if (ms != null) {
    const n = Number(ms);
    if (Number.isFinite(n)) return Math.max(0, n);
  }
  const raw = headers['retry-after'] || headers['Retry-After'];
  if (raw == null) return null;
  const asNum = Number(raw);
  if (Number.isFinite(asNum)) return Math.max(0, asNum * 1000);
  const at = Date.parse(String(raw));
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return null;
}

// full jitter 退避：base * 2^attempt 后取 [0, 上限) 随机，避免多客户端同时重试打爆上游
function backoffDelay(attempt, { baseMs = 200, capMs = 2000, maxMs = 30000 } = {}) {
  const exp = Math.min(capMs, baseMs * Math.pow(2, attempt));
  const jittered = Math.floor(Math.random() * (exp + 1));
  return Math.min(maxMs, jittered);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 可降级判定：这些错误才触发切下一个模型；其余 4xx 参数错误不降级
// 404 = 上游没有该模型（常见于 embeddings），应降级尝试下一家
const FALLBACK_STATUS = new Set([404, 408, 429, 402, 403, 500, 502, 503, 504, 520, 524]);

// ---------------- 链路执行（chat / embeddings 共用） ----------------
async function runChain(chain, payload, ctx, res) {
  const { kind, taskType, token, stream, modelSpec } = ctx;
  // 健康分调序：滑动窗口内样本充足（≥5 次）的条目，健康分 ≥80 的前置、≤30 且非首位的后置；
  // 其余保持配置顺序——链路语义（快模型在前/深模型在后）仍是主序，健康分只做微调。
  // 指定模型（auto 变体除外）时不调序：用户钉定的链头必须保持首位，否则钉定失效
  const pinned = modelSpec && modelSpec !== 'auto' && !modelSpec.startsWith('auto:') && modelSpec !== 'router';
  if (!pinned && chain.length > 1) {
    const scored = chain.map((e, idx) => ({ e, idx, score: metrics.getScore(e.qualifiedId) }));
    const head = scored.filter((x) => x.score != null && x.score >= 80).sort((a, b) => b.score - a.score);
    const tail = scored.filter((x) => x.score != null && x.score <= 30).sort((a, b) => a.score - b.score);
    const mid = scored.filter((x) => !head.includes(x) && !tail.includes(x)).sort((a, b) => a.idx - b.idx);
    const next = [...head, ...mid, ...tail].map((x) => x.e);
    if (next.some((e, i) => e !== chain[i])) {
      log(`⇅ 健康分调序: ${next.map((e) => e.qualifiedId).join(' → ')}`);
      chain = next;
    }
  }
  // 层级排序（借鉴 9router 订阅优先思想，置于健康分调序之后叠加）：
  // tier = subscription（订阅账号，边际成本 0）> free（免费渠道）> paid（付费 API）；
  // 层级内保持既有顺序（配置语义/健康分调序结果），仅当层级不同才重排
  if (!pinned && chain.length > 1) {
    const tierOf = (e) => (e.provider.type === 'oauth' ? 0 : e.provider.tier === 'free' ? 1 : e.provider.tier === 'paid' ? 2 : 1);
    const tiered = [...chain].sort((a, b) => tierOf(a) - tierOf(b));
    if (tiered.some((e, i) => e !== chain[i])) {
      log(`⇋ 层级排序: ${tiered.map((e) => e.qualifiedId).join(' → ')}`);
      chain = tiered;
    }
  }
  // auto 变体调序：auto:fast（p50 升序）/ auto:cheap（免费优先）/ auto:offline（无按天日限渠道）
  if (ctx.variant && chain.length > 1) {
    const before = chain.map((e) => e.qualifiedId);
    chain = applyAutoVariant(chain, ctx.variant);
    const after = chain.map((e) => e.qualifiedId);
    if (after.join() !== before.join()) {
      log(`⚡ auto:${ctx.variant} 链路重排: ${after.join(' → ')}`);
    }
  }
  const requestAbort = new AbortController();
  const onRequestAborted = () => requestAbort.abort(new Error('客户端已取消请求'));
  if (ctx.req && !ctx.req.destroyed) ctx.req.once('aborted', onRequestAborted);
  const chainDesc = chain.map((e) => e.qualifiedId);
  log(`▶ ${kind} 任务类型=${taskType || '-'} 请求模型=${modelSpec}${ctx.chainOverride ? '（请求级覆盖）' : ''} 令牌=${token ? token.name : 'master'} 链路长度=${chain.length}`);
  const startedAt = Date.now();

  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    const pname = entry.provider.name;

    // 0) 无凭据跳过：缺 Key 的渠道必然 401，白白占用一次往返与调度名额
    if (!providerHasCredentials(entry.provider)) {
      log(`  ⏸ #${i + 1} ${entry.qualifiedId} 未配置凭据（Key/OAuth 均为空），跳过`);
      continue;
    }
    // 1) 自动禁用检查
    const ban = quota.getBan(pname);
    if (ban && ban.blocked) {
      log(`  ⏸ #${i + 1} ${entry.qualifiedId} 已自动禁用（至 ${new Date(ban.until).toLocaleTimeString()}）：${ban.reason}`);
      continue;
    }
    // 2) 冷却中（429/403 后 60s）跳过
    const cooldownUntil = quota.getCooldown(pname);
    if (cooldownUntil > Date.now()) {
      log(`  ⏸ #${i + 1} ${entry.qualifiedId} 供应商冷却中，跳过`);
      continue;
    }
    // 2.5) 官方额度检查（探测缓存 15 分钟内有效）：渠道级耗尽跳整渠道；免费日限按模型拦截
    const oq = quota.getOfficialQuota(pname)?.result;
    if (usageLib.isExhausted(oq)) {
      log(`  ⏸ #${i + 1} ${entry.qualifiedId} 官方额度已耗尽，跳过`);
      continue;
    }
    if (usageLib.isModelExhausted(oq, entry.model.id, entry.free === true)) {
      log(`  ⏸ #${i + 1} ${entry.qualifiedId} 免费日限已用尽（${oq.kind === 'credits' ? `free ${oq.usedToday}/${oq.dailyCap} 次` : `模型 ${entry.model.id} 达官方 RPD`}），跳过`);
      continue;
    }
    // 2.7) token 维度限频（TPM/TPD）：渠道配 tpmLimit/tpdLimit 时启用，按模型独立计数
    if (entry.provider.tpmLimit || entry.provider.tpdLimit) {
      const ts = metrics.getTokenStat(pname, entry.model.id, Date.now(), providerQuotaTimeZone(entry.provider, pname));
      if (entry.provider.tpmLimit && ts.tokensCurrentMinute >= entry.provider.tpmLimit) {
        log(`  ⏸ #${i + 1} ${entry.qualifiedId} TPM 达限（当前分钟 ${ts.tokensCurrentMinute}/${entry.provider.tpmLimit} tokens），跳过`);
        continue;
      }
      if (entry.provider.tpdLimit && ts.tokensToday >= entry.provider.tpdLimit) {
        log(`  ⏸ #${i + 1} ${entry.qualifiedId} TPD 达限（今日 ${ts.tokensToday}/${entry.provider.tpdLimit} tokens），跳过`);
        continue;
      }
    }
    // 3) 日限额检查
    const summary = quota.getSummary();
    const dayStat = (summary.day[pname] || { calls: 0 });
    if (entry.provider.dailyLimit != null && dayStat.calls >= entry.provider.dailyLimit) {
      log(`  ⏸ #${i + 1} ${entry.qualifiedId} 日限额 ${entry.provider.dailyLimit} 已用尽，跳过`);
      continue;
    }
    // 4) 原子预留最小请求间隔，并获取全局/渠道并发许可
    await reserveProviderRequest(pname);
    let releaseProvider = null;
    let releaseGlobal = null;
    try {
      releaseProvider = providerLimiter(pname, entry.provider.maxConcurrent || 4, 32).tryAcquire();
      if (!releaseProvider) {
        log(`  ⏸ #${i + 1} ${entry.qualifiedId} 并发已满，跳过`);
        continue;
      }
      releaseGlobal = globalSemaphore.tryAcquire();
      if (!releaseGlobal) {
        releaseProvider();
        log(`  ⏸ #${i + 1} ${entry.qualifiedId} 全局并发已满，跳过`);
        continue;
      }
    } catch (e) {
      if (releaseProvider) releaseProvider();
      if (releaseGlobal) releaseGlobal();
      log(`  ⏸ #${i + 1} ${entry.qualifiedId} 并发许可不可用: ${e.message}`);
      continue;
    }
    let released = false;
    const releaseAll = () => {
      if (released) return;
      released = true;
      if (releaseGlobal) releaseGlobal();
      if (releaseProvider) releaseProvider();
    };

    // 5) 调用上游
    //    a) 多 Key 池：401/403/429 时同模型内换下一把 Key 重试
    //    b) 同链路内重试：仅对瞬时错误（408/429/5xx/网络错/空响应），遵守 Retry-After + full jitter 退避，
    //       最多 2 次；400/401/403/404 属确定性错误，直接降级不重试（重试=花费乘数，协议层无幂等键）
    //    路由组 keysByProvider 覆盖默认池：组绑定的 Key 只在该组的请求中使用
    const t0 = Date.now();
    let upstream = null, netErr = null;
    const groupKeys = ctx.routeGroup?.keysByProvider?.[pname];
    const keyPool = (groupKeys && groupKeys.length) ? groupKeys : pickKeys(entry.provider);
    const attemptLog = [];
    const maxSameChainRetries = cfg.gateway.maxSameChainRetries == null ? 2 : Number(cfg.gateway.maxSameChainRetries);
    const backoffCfg = {
      baseMs: cfg.gateway.retryBaseMs || 200,
      capMs: cfg.gateway.retryCapMs || 2000,
      maxMs: cfg.gateway.retryMaxMs || 30000,
    };
    for (let k = 0; k < keyPool.length; k++) {
      let sameChainAttempt = 0;
      while (true) {
        const attemptAt = Date.now();
        try {
          upstream = await callUpstream(entry, payload, {
            kind, timeoutMs: cfg.gateway.requestTimeoutMs, localPort: cfg.gateway.port,
            apiKeyOverride: keyPool[k] || undefined,
            onTokenRefreshed: () => { persistConfig(); invalidateConfigCache(); },
            signal: requestAbort.signal,
          });
          if (upstream.statusCode < 400) break;
          const st = upstream.statusCode;
          // 确定性错误：换下一把 Key（若还有）或直接降级，不做同链路重试
          if ([401, 403, 404, 400].includes(st) || st === 402) {
            if ([401, 403].includes(st) && k < keyPool.length - 1) {
              log(`  ↻ #${i + 1} ${entry.qualifiedId} HTTP ${st}，换下一把 Key 重试`);
              upstream.resume();
              upstream = null;
              k++;
              sameChainAttempt = 0;
              continue;
            }
            break;
          }
          // 瞬时错误：遵守 Retry-After，full jitter 退避后同模型重试（上限 2 次）
          const transient = st === 408 || st === 429 || st >= 500;
          if (transient && sameChainAttempt < maxSameChainRetries) {
            const retryAfter = parseRetryAfter(upstream.headers);
            const waitMs = retryAfter != null
              ? Math.min(retryAfter, backoffCfg.maxMs)
              : backoffDelay(sameChainAttempt, backoffCfg);
            attemptLog.push({ attempt: sameChainAttempt + 1, status: st, waitedMs: waitMs, source: retryAfter != null ? 'retry-after' : 'jitter' });
            log(`  ⏳ #${i + 1} ${entry.qualifiedId} HTTP ${st}，${retryAfter != null ? `按 Retry-After 等待` : '退避'} ${waitMs}ms 后重试（${sameChainAttempt + 1}/${maxSameChainRetries}）`);
            upstream.resume();
            upstream = null;
            sameChainAttempt++;
            if (requestAbort.signal.aborted) { netErr = new Error('客户端已取消请求'); break; }
            await sleep(waitMs);
            continue;
          }
          break;
        } catch (err) {
          // 网络/超时：同链路重试
          if (sameChainAttempt < maxSameChainRetries && !requestAbort.signal.aborted) {
            const waitMs = backoffDelay(sameChainAttempt, backoffCfg);
            attemptLog.push({ attempt: sameChainAttempt + 1, status: 0, waitedMs: waitMs, source: 'jitter', error: err.message });
            log(`  ⏳ #${i + 1} ${entry.qualifiedId} ${err.message}，退避 ${waitMs}ms 后重试（${sameChainAttempt + 1}/${maxSameChainRetries}）`);
            sameChainAttempt++;
            await sleep(waitMs);
            continue;
          }
          netErr = err; upstream = null;
          break;
        }
      }
      if (netErr || (upstream && upstream.statusCode < 400)) break;
      if (upstream && upstream.statusCode >= 400 && k < keyPool.length - 1) { upstream.resume(); upstream = null; k++; continue; }
      break;
    }

    if (netErr) {
      releaseAll();
      log(`  ✗ #${i + 1} ${entry.qualifiedId} 异常: ${netErr.message}`);
      quota.recordCall(pname, false);
      metrics.recordResult(entry.qualifiedId, false, Date.now() - t0);
      maybeAutoBan(pname);
      continue; // 网络/超时错误 → 降级
    }

    try {
      if (upstream.statusCode >= 400) {
        const detail = await readErrorDetail(upstream);
        releaseAll();
        log(`  ✗ #${i + 1} ${entry.qualifiedId} HTTP ${upstream.statusCode}: ${detail}`);
        quota.recordCall(pname, false);
        metrics.recordResult(entry.qualifiedId, false, Date.now() - t0);
        maybeAutoBan(pname);
        if (FALLBACK_STATUS.has(upstream.statusCode)) {
          if (upstream.statusCode === 429 || upstream.statusCode === 403) {
            // GLM Coding Plan 套餐到期（429 code=1309）是账户级长态：冷却 30 分钟，避免每 60s 反复打
            if (/套餐已到期|1309/.test(detail)) {
              quota.recordCooldown(pname, Date.now() + 30 * 60000);
              log(`  ⏸ ${pname} 订阅套餐已到期，冷却 30 分钟（续订后自动恢复）`);
            } else {
              quota.recordCooldown(pname, Date.now() + 60000);
            }
          }
          continue; // 降级
        }
        const errMsg = { message: detail, provider: pname, model: entry.model.id };
        if (ctx.anthropic) return json(res, upstream.statusCode, { type: 'error', error: { type: 'api_error', message: detail } });
        return json(res, upstream.statusCode, { error: errMsg });
      }

      // 成功（实际调用次数由流式/非流式路径记账，这里不重复计数）
      quota.clearBan(pname);

      if (stream) return await proxyStream(upstream, res, { entry, chainDesc, idx: i, ctx: { ...ctx, abort: requestAbort }, t0, releaseAll, payload });

      // 非流式：读完整响应，受配置字节上限保护
      const chunks = [];
      let responseBytes = 0;
      const maxResponseBytes = cfg.gateway.maxResponseBytes || 32 * 1024 * 1024;
      for await (const chunk of upstream) {
        responseBytes += chunk.length;
        if (responseBytes > maxResponseBytes) {
          upstream.destroy(); // 立即关闭底层流，避免 keepAlive socket 带着未读数据滞留
          throw new Error(`上游响应超过 ${maxResponseBytes} 字节限制`);
        }
        chunks.push(chunk);
      }
      const buf = Buffer.concat(chunks);
      releaseAll();
      let data;
      try { data = JSON.parse(buf.toString('utf-8')); } catch (_) { data = { raw: buf.toString('utf-8') }; }

      const usage = extractUsage(data, payload);
      const okLatency = Date.now() - t0;
      const costResult = calcCostResult(entry, usage);
      const costUsd = costResult.usd;
      quota.recordCall(pname, true, usage.tokensIn, usage.tokensOut, { id: entry.model.id, free: entry.free === true, priceIn: entry.model.priceIn, priceOut: entry.model.priceOut, billingMode: costResult.billingMode }, costUsd);
      metrics.recordResult(entry.qualifiedId, true, okLatency);
      metrics.recordTokens(pname, entry.model.id, usage.tokensIn, usage.tokensOut, Date.now(), providerQuotaTimeZone(entry.provider, pname));
      if (token) quota.recordTokenUsage(token.id, usage.tokensIn, usage.tokensOut, true, costUsd);
      const histTs = Date.now();
      const respText = data.choices?.[0]?.message?.content ?? JSON.stringify(data).slice(0, 500);
      quota.recordHistory({
        ts: histTs,
        taskType, token: token ? token.name : 'master', used: entry.qualifiedId, ok: true,
        latencyMs: okLatency, chain: chainDesc, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut,
        uncachedIn: usage.uncachedIn, cachedRead: usage.cachedRead, cacheWrite: usage.cacheWrite,
        reasoning: usage.reasoning, cacheHitRate: usage.cacheHitRate,
        usageSource: usage.estimated ? 'estimated' : 'provider',
        resolvedModel: usage.resolvedModel || data?.model || undefined,
        attempts: attemptLog.length ? attemptLog : undefined,
        usd: Math.round(costUsd * 1e6) / 1e6,
        stream: false, kind, client: ctx.client || '', ip: ctx.ip || '',
      });
      replayStore.store(histTs, payload.messages, respText);
      if (i > 0) notify.send('fallback', `⚠ 降级到 ${entry.qualifiedId}`, `链头失败，当前使用第 ${i + 1} 顺位（任务类型 ${taskType || '-'}）`, { key: `fallback:${pname}` });
      detectModelDrift(pname, entry.model.id, usage.resolvedModel || data?.model);
      otel.recordSpan({
        name: 'chat ' + (kind || 'chat'), traceId: ctx.traceId,
        startMs: t0, endMs: histTs, provider: pname,
        requestedModel: entry.model.id, resolvedModel: usage.resolvedModel || data?.model,
        tokensIn: usage.tokensIn, tokensOut: usage.tokensOut,
        cachedRead: usage.cachedRead, reasoning: usage.reasoning,
        ok: true, stream: false, taskType, usageSource: usage.estimated ? 'estimated' : 'provider',
      });

      // 网关元数据（不破坏 OpenAI 结构）
      if (data && typeof data === 'object' && data.gateway === undefined) {
        data.gateway = {
          provider: pname,
          model: entry.model.id,
          taskType,
          fallbackIndex: i + 1,
          chainTried: chainDesc.slice(0, i + 1),
          latencyMs: okLatency,
          usageEstimated: usage.estimated || undefined,
          usd: costUsd ? Math.round(costUsd * 1e6) / 1e6 : undefined,
        };
      }
      // Anthropic 兼容：OpenAI 响应 → Claude Messages 格式（缓存存 OpenAI 原型，命中时按需转换）
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Gateway-Provider': pname,
        'X-Gateway-Model': entry.model.id,
        'X-Gateway-Tokens': `${usage.tokensIn}+${usage.tokensOut}`,
        'X-Gateway-Usd': costUsd.toFixed(6),
      });
      // 写入精确缓存（非流式、auto 路由、无错误的完整响应）
      if (ctx.cacheKey) responseCache.set(ctx.cacheKey, data, { provider: pname, model: entry.model.id, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut });
      res.end(JSON.stringify(ctx.anthropic ? openAIToAnthropic(data) : data));
      log(`  ✓ #${i + 1} ${entry.qualifiedId} 成功 ${Date.now() - t0}ms (in:${usage.tokensIn} out:${usage.tokensOut}${usage.estimated ? ' ~est' : ''}${costUsd ? ` $${costUsd.toFixed(5)}` : ''})`);
      return;
    } catch (err) {
      releaseAll();
      log(`  ✗ #${i + 1} ${entry.qualifiedId} 异常: ${err.message}`);
      quota.recordCall(pname, false);
      metrics.recordResult(entry.qualifiedId, false, Date.now() - t0);
      maybeAutoBan(pname);
      continue; // 网络/超时错误 → 降级
    }
  }

  quota.recordHistory({
    taskType, token: token ? token.name : 'master', used: null, ok: false,
    latencyMs: Date.now() - startedAt, chain: chainDesc, tokensIn: 0, tokensOut: 0, stream: !!stream, kind,
    client: ctx.client || '', ip: ctx.ip || '',
  });
  log(`  ✗✗ 全部链路失败（${chain.length} 个模型）`);
  notify.send('all_failed', `✗✗ 全链路失败（${chain.length} 个模型）`, `任务类型 ${taskType || '-'}，请求模型 ${modelSpec || '-'}`, { key: 'all_failed' });
  if (ctx.anthropic) return json(res, 502, { type: 'error', error: { type: 'api_error', message: '所有模型均不可用' } });
  return json(res, 502, {
    error: {
      message: '所有模型均不可用',
      taskType,
      chainTried: chainDesc,
      hint: '请到 /admin 检查供应商状态，或稍后重试',
    },
  });
}

// 熔断判据（双通道）：
//   快路径 —— 连续失败 streak ≥ 阈值（对突发硬故障响应快）
//   稳路径 —— 滑动窗口错误率 ≥ 阈值且样本数 ≥ 最小样本量
//     （连续 streak 会被任意一次成功清零，半数报错的渠道因此永不熔断；
//      最小样本量则避免低流量渠道因个别失败被误判 —— 这是 LiteLLM 的已知教训）
// 命中后推送 Webhook。
function maybeAutoBan(pname) {
  const p = cfg.providers.find((x) => x.name === pname);
  if (!p || p.autoBan === false) return;

  // 已有熔断中：不重复升级
  if (quota.getBan(pname)?.blocked) return;

  const minutes = cfg.gateway.autoBanMinutes || 10;
  const threshold = cfg.gateway.autoBanThreshold || 0;
  let ban = threshold ? quota.checkAutoBan(pname, threshold, minutes) : null;

  if (!ban) {
    const minSamples = Number(cfg.gateway.autoBanMinSamples) || 0;
    const errorRateThreshold = Number(cfg.gateway.autoBanErrorRate) || 0;
    if (minSamples > 0 && errorRateThreshold > 0) {
      const win = metrics.getProviderWindow(pname);
      if (win.sample && win.n >= minSamples && win.errorRate >= errorRateThreshold) {
        ban = quota.banByErrorRate(pname, win, minutes);
      }
    }
  }

  if (ban) {
    log(`  ⛔ ${pname} ${ban.reason}`);
    notify.send('ban', `⛔ ${pname} 已熔断`, ban.reason, { key: `ban:${pname}`, force: true });
  }
}

// ---- 官方额度探测（缓存 15 分钟，供路由跳过与管理台展示） ----
async function refreshOfficialQuota(providerName) {
  const p = cfg.providers.find((x) => x.name === providerName);
  if (!p) return null;
  // 探测时带上本地计数快照：freeCalls 供 OpenRouter free 日限对照，models 供 Google 按模型 RPD
  const stat = quota.getDayStat(providerName);
  const localStat = { calls: stat.calls, freeCalls: stat.freeCalls || 0, models: stat.models || {} };
  const result = await usageLib.probeProvider(p, localStat);
  quota.recordOfficialQuota(providerName, result);
  return result;
}

async function refreshAllQuotas() {
  if (process.env.MODEL_GATEWAY_DISABLE_EXTERNAL === '1') return {};
  const enabled = cfg.providers.filter((x) => x.enabled);
  const entries = await Promise.all(enabled.map(async (p) => [p.name, await refreshOfficialQuota(p.name)]));
  return Object.fromEntries(entries);
}

// ---- Anthropic 流式转换：OpenAI chat SSE → Claude Messages SSE（行缓冲，text-only） ----
// usage 语义对齐 Claude 官方事件序列：message_start 播种（output_tokens 是 1/2/3 游标），
// message_delta 才是真值 —— 此处累计 delta 文本并在 message_delta 给出真实值。
function anthropicSSETransform() {
  const { Transform } = require('stream');
  let buffer = '';
  let started = false;
  let textBlockOpen = false;
  let stopReason = null;
  let ended = false;
  const toolBlocks = new Map();
  let nextBlockIndex = 1;
  let outputText = '';               // 累计输出文本，用于 output_tokens 估算
  let usageFromProvider = null;      // 上游若给了真实 usage 优先采用
  let toolArgsChars = 0;             // 工具参数也是输出 token 的一部分

  const t = new Transform({
    transform(chunk, _enc, cb) {
      buffer += chunk.toString('utf-8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return cb();
        let json;
        try { json = JSON.parse(data); } catch (_) { continue; }
        const choice = (json.choices || [])[0] || {};
        if (choice.finish_reason) stopReason = choice.finish_reason;
        // 捕获上游真实 usage（OpenAI 形态：prompt_tokens/completion_tokens）
        if (json.usage && typeof json.usage.completion_tokens === 'number') {
          usageFromProvider = {
            inputTokens: json.usage.prompt_tokens || 0,
            outputTokens: json.usage.completion_tokens || 0,
            cachedRead: json.usage.prompt_tokens_details?.cached_tokens || 0,
          };
        }
        const events = [];
        if (!started) {
          events.push(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: json.id || 'msg_gateway', type: 'message', role: 'assistant', model: json.model || '', content: [], usage: { input_tokens: json.usage?.prompt_tokens || 0, output_tokens: 1 } } })}\n\n`);
          started = true;
        }
        const text = choice.delta?.content;
        if (typeof text === 'string' && text.length) {
          outputText += text;
          if (!textBlockOpen) {
            events.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
            textBlockOpen = true;
          }
          events.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`);
        }
        for (const call of choice.delta?.tool_calls || []) {
          const key = call.index ?? 0;
          let blockIndex = toolBlocks.get(key);
          if (blockIndex == null) {
            blockIndex = nextBlockIndex++;
            toolBlocks.set(key, blockIndex);
            const fn = call.function || {};
            events.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: blockIndex, content_block: { type: 'tool_use', id: call.id || `tool_${blockIndex}`, name: fn.name || 'tool', input: {} } })}\n\n`);
          }
          const args = call.function?.arguments;
          if (typeof args === 'string' && args) {
            toolArgsChars += args.length;
            events.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blockIndex, delta: { type: 'input_json_delta', partial_json: args } })}\n\n`);
          }
        }
        if (events.length) t.push(events.join(''));
      }
      cb();
    },
    flush(cb) { emitEnd(); cb(); },
  });

  function emitEnd() {
    if (ended) return;
    ended = true;
    const events = [];
    if (textBlockOpen) events.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    for (const blockIndex of toolBlocks.values()) {
      events.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blockIndex })}\n\n`);
    }
    // 输出 token 真值：优先用上游真实 usage，否则按累计文本 + 工具参数估算
    const outputTokens = usageFromProvider
      ? usageFromProvider.outputTokens
      : estimateTokens(outputText) + Math.ceil(toolArgsChars / 4);
    const usage = { output_tokens: outputTokens };
    if (usageFromProvider && usageFromProvider.cachedRead) {
      usage.cache_read_input_tokens = usageFromProvider.cachedRead;
    }
    const reason = stopReason === 'length' ? 'max_tokens' : stopReason === 'tool_calls' ? 'tool_use' : 'end_turn';
    events.push(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: reason }, usage })}\n\n`);
    events.push(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    t.push(events.join(''));
    t.end();
  }
  return t;
}
async function proxyStream(upstream, res, { entry, chainDesc, idx, ctx, t0, releaseAll, payload }) {
  const { taskType, token, kind } = ctx;
  let usage = {
    tokensIn: 0, tokensOut: 0, uncachedIn: 0, cachedRead: 0,
    cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0, reasoning: 0, cacheHitRate: 0,
    estimated: true, responseText: '',
  };
  // 流式保真四指标：TTFB / chunk 数 / 是否收到 [DONE] / 截断原因
  let sawDone = false;
  let settled = false;
  let ttfbMs = null;
  let chunkCount = 0;
  let resolvedModel = null;
  let truncatedReason = null;
  const tap = tapSSEUsage((u) => {
    if (u.ttfbMs != null && ttfbMs == null) ttfbMs = u.ttfbMs;
    if (u.chunkCount != null) chunkCount = u.chunkCount;
    if (u.resolvedModel) resolvedModel = u.resolvedModel;
    if (u.done === true) { sawDone = true; return; }
    if (u.truncated) { truncatedReason = truncatedReason || 'upstream-eof'; return; }
    if (u.usage) {
      // 上游给了真实 usage（含缓存/思维链维度）
      usage = { ...usage, ...u.usage, estimated: false, responseText: usage.responseText };
      return;
    }
    if (u.deltaContent) {
      usage.tokensOut += estimateTokens(u.deltaContent);
      const maxTextBytes = Math.min(cfg.gateway.maxReplayEntryBytes || 1024 * 1024, 512 * 1024);
      if (Buffer.byteLength(usage.responseText) < maxTextBytes) usage.responseText += u.deltaContent;
    }
  }, { maxSseLineBytes: cfg.gateway.maxSseLineBytes || 1024 * 1024, startedAt: t0 });
  const finish = (ok, error) => {
    if (settled) return;
    settled = true;
    clearTimeout(idleTimer);
    if (typeof releaseAll === 'function') releaseAll();
    if (!truncatedReason && (!ok || !sawDone)) truncatedReason = truncatedReason || (error ? classifyTruncation(error) : 'upstream-eof');
    const costResult = ok ? calcCostResult(entry, usage) : { usd: 0, breakdown: null, cacheHitRate: 0 };
    const costUsd = costResult.usd;
    if (ok) {
      quota.recordCall(entry.provider.name, true, usage.tokensIn, usage.tokensOut, { id: entry.model.id, free: entry.free === true, priceIn: entry.model.priceIn, priceOut: entry.model.priceOut, billingMode: entry.model.billingMode }, costUsd);
      metrics.recordResult(entry.qualifiedId, true, Date.now() - t0);
      metrics.recordTokens(entry.provider.name, entry.model.id, usage.tokensIn, usage.tokensOut, Date.now(), providerQuotaTimeZone(entry.provider));
      if (token) quota.recordTokenUsage(token.id, usage.tokensIn, usage.tokensOut, true, costUsd);
    } else {
      quota.recordCall(entry.provider.name, false);
      metrics.recordResult(entry.qualifiedId, false, Date.now() - t0);
    }
    const histTs = Date.now();
    if (ok) replayStore.store(histTs, payload.messages, usage.responseText);
    quota.recordHistory({
      ts: histTs, taskType, token: token ? token.name : 'master', used: entry.qualifiedId, ok,
      latencyMs: Date.now() - t0, chain: chainDesc, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut,
      uncachedIn: usage.uncachedIn, cachedRead: usage.cachedRead, cacheWrite: usage.cacheWrite,
      reasoning: usage.reasoning, cacheHitRate: usage.cacheHitRate,
      usageSource: usage.estimated ? 'estimated' : 'provider',
      ttfbMs, chunkCount, sawDone, truncatedReason,
      resolvedModel: resolvedModel || undefined,
      usd: ok ? Math.round(costUsd * 1e6) / 1e6 : 0,
      stream: true, kind, client: ctx.client || '', ip: ctx.ip || '', error: error ? error.message : undefined,
    });
    if (ok && idx > 0) notify.send('fallback', `⚠ 降级到 ${entry.qualifiedId}`, `流式请求使用第 ${idx + 1} 顺位`, { key: `fallback:${entry.provider.name}` });
    if (ok) {
      detectModelDrift(entry.provider.name, entry.model.id, resolvedModel);
      otel.recordSpan({
        name: 'chat ' + kind, traceId: ctx.traceId,
        startMs: t0, endMs: histTs, provider: entry.provider.name,
        requestedModel: entry.model.id, resolvedModel,
        tokensIn: usage.tokensIn, tokensOut: usage.tokensOut,
        cachedRead: usage.cachedRead, reasoning: usage.reasoning,
        ok: true, stream: true, taskType, usageSource: usage.estimated ? 'estimated' : 'provider',
      });
    }
    // 截断的流在协议上与正常结束的流无法区分，而上游照样计费 → 单独告警
    if (ok && !sawDone) {
      notify.send('truncated', `✂️ 流被截断：${entry.qualifiedId}`, `原因 ${truncatedReason}，chunk ${chunkCount}，首字节 ${ttfbMs}ms（供应商可能已计费）`, { key: `truncated:${entry.qualifiedId}` });
    }
    log(`  ${ok ? '✓' : '✗'} #${idx + 1} ${entry.qualifiedId} ${ok ? '流式响应' : '流式中断' } ${Date.now() - t0}ms` +
      `${ttfbMs != null ? ` ttfb:${ttfbMs}ms` : ''} chunk:${chunkCount}${sawDone ? '' : ` 截断(${truncatedReason || 'eof'})`}${error ? `: ${error.message}` : ''}`);
  };
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Gateway-Provider': entry.provider.name,
    'X-Gateway-Model': entry.model.id,
    'X-Gateway-Chain': JSON.stringify(chainDesc),
    'X-Gateway-Tokens': 'streaming',
  });
  const idleMs = cfg.gateway.streamIdleTimeoutMs || 120000;
  let idleTimer = null;
  const onIdle = () => {
    const error = new Error(`流式空闲超过 ${idleMs}ms`);
    truncatedReason = 'idle-timeout';
    log(`  ⏱ ${entry.qualifiedId} ${error.message}`);
    finish(false, error);
    try { upstream.destroy(error); } catch (_) {}
  };
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(onIdle, idleMs);
  };
  armIdle();
  const touch = () => armIdle();
  upstream.on('data', touch);

  const streams = ctx.anthropic ? [upstream, tap, anthropicSSETransform(), res] : [upstream, tap, res];
  pipeline(streams, (error) => {
    if (error) {
      if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') log(`  ✗ ${entry.qualifiedId} 流式管道错误: ${error.message}`);
      finish(false, error);
    } else {
      finish(sawDone, sawDone ? null : new Error('上游流在 [DONE] 前结束'));
    }
  });
  const onClose = () => {
    if (!settled && !res.writableFinished) finish(false, new Error('客户端已断开'));
  };
  res.once('close', onClose);
}

// ---------------- /v1/chat/completions ----------------
async function handleChat(req, res, token, master = false) {
  let payload;
  try {
    payload = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024);
  } catch (e) {
    return json(res, 400, { error: { message: '请求体解析失败: ' + e.message } });
  }
  try { validateChatPayload(payload); }
  catch (e) { return json(res, 400, { error: { message: e.message, type: 'invalid_request_error' } }); }
  return runChatCompletion(req, res, payload, token, { kind: 'chat', master });
}

// chat 主流程（OpenAI 与 Anthropic 兼容端点共用）
async function runChatCompletion(req, res, payload, token, { kind = 'chat', anthropic = false, master = false } = {}) {
  const messages = payload.messages || [];
  const stream = !!payload.stream;
  // 强制注入 stream_options.include_usage：OpenAI 兼容流式默认不返回 usage，
  // 不注入就只能估算（不准 + 配额逃逸面）。客户端显式写了 include_usage 的不覆盖。
  payload = ensureIncludeUsage(payload);
  const rawSpec = resolveAlias(payload.model || 'auto');
  const parsed = parseAutoSpec(rawSpec);
  if (!parsed) {
    return json(res, 400, { error: { message: `未知 auto 变体: ${rawSpec}（可用: ${AUTO_VARIANTS.map((v) => 'auto:' + v).join(' / ')}）` } });
  }
  const { modelSpec, variant } = parsed;
  const userText = extractText(messages);
  const vision = isVisionRequest(messages);
  const taskType = detectTaskType(userText);

  // 请求级链路覆盖：仅主密钥可用于调试/临时切换
  let chainOverride = null;
  if (Array.isArray(payload.chain) && payload.chain.length) {
    if (!master) return json(res, 403, { error: { message: '请求级 chain 仅限主密钥使用', type: 'permission_error' } });
    chainOverride = payload.chain
      .map((spec) => modelIndex.byQualified.get(String(spec)) || modelIndex.byPlain.get(String(spec)))
      .filter(Boolean);
    if (!chainOverride.length) {
      return json(res, 400, { error: { message: `chain 覆盖中没有任何可识别的模型: ${payload.chain.join(', ')}` } });
    }
    chainOverride = chainOverride.filter((e) => e.type === 'chat');
  }

  // 自定义路由组：model = "group:<id|名称>" 显式指定 → 调用范围限定为组内模型（Key 池照常轮询）；
  // auto 请求若有「启用中」的路由组，则该组接管默认任务链路
  let routeGroup = null;
  let routeGroupViaActive = false;
  if (modelSpec.startsWith('group:')) {
    const gid = modelSpec.slice(6).trim();
    routeGroup = (cfg.routeGroups || []).find((g) => g.id === gid || g.name === gid);
    if (!routeGroup) {
      return json(res, 404, { error: { message: `未知路由组: ${gid}（可在管理台「链路」页创建）` } });
    }
  } else if (modelSpec === 'auto' || modelSpec.startsWith('auto:')) {
    routeGroup = (cfg.routeGroups || []).find((g) => g.active) || null;
    routeGroupViaActive = !!routeGroup;
  }

  // 精确缓存：非流式 + 未关闭缓存时，同（模型规格 + 参数 + 消息 + 令牌范围）24h 内直接返回
  const cacheKeyStr = (!stream && !chainOverride && cfg.gateway.cache !== false) ? responseCache.makeKey(rawSpec, payload, token) : null;
  if (cacheKeyStr) {
    const hit = responseCache.get(cacheKeyStr);
    if (hit) {
      log(`⚡ 缓存命中 ${rawSpec} (in:${hit.tokensIn} out:${hit.tokensOut})`);
      quota.recordHistory({
        taskType, token: token ? token.name : 'master', used: 'cache', ok: true,
        latencyMs: 0, chain: [], tokensIn: hit.tokensIn, tokensOut: hit.tokensOut,
        stream: false, kind, client: req.headers['user-agent'] || '', ip: req.socket.remoteAddress || '', cache: true,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Gateway-Provider': hit.provider,
        'X-Gateway-Model': hit.model,
        'X-Gateway-Tokens': `${hit.tokensIn}+${hit.tokensOut}`,
        'X-Gateway-Cache': 'hit',
      });
      return res.end(anthropic ? JSON.stringify(openAIToAnthropic(hit.data)) : hit.body);
    }
  }

  let chain = chainOverride;
  if (!chain && routeGroup) {
    // 路由组链路：组内模型按配置顺序（qualifiedId 优先，裸 ID 回退），vision 过滤 + 令牌范围照常生效
    chain = (routeGroup.models || [])
      .map((spec) => modelIndex.byQualified.get(spec) || modelIndex.byPlain.get(spec))
      .filter(Boolean)
      .filter((e) => e.type === 'chat');
    if (vision) {
      chain = chain.filter((e) => e.model.vision === true);
    }
    const allowedIds = tokensLib.scopeToQualifiedIds(cfg, token);
    if (allowedIds) chain = chain.filter((e) => allowedIds.has(e.qualifiedId));
    if (!chain.length) {
      return json(res, 502, { error: { message: `路由组「${routeGroup.name}」内没有可用模型（组内 ID 需与模型库一致；含图请求需组内有 vision 模型）` } });
    }
    // 智能路由开关：按任务难度 + 模型能力分（arena.ai 排名）选档——命中档前置
    if (routeGroup.smart) {
      const difficulty = detectDifficulty(extractText(payload.messages || []));
      chain = reorderGroupByCapability(chain, difficulty);
      const heads = chain.slice(0, 3).map((e) => {
        const t = modelTierSmart(e.model);
        return e.qualifiedId + (t.source === 'arena' ? '(rank' + t.rank + ')' : '(估)');
      });
      log(`◆ 路由组「${routeGroup.name}」命中${routeGroupViaActive ? '（当前启用，接管 auto）' : ''}，难度=${difficulty}，链路长度=${chain.length}，头部=${heads.join(',')}`);
    } else {
      log(`◆ 路由组「${routeGroup.name}」命中${routeGroupViaActive ? '（当前启用，接管 auto）' : ''}，链路长度=${chain.length}`);
    }
  }
  if (!chain) {
    const allowedIds = tokensLib.scopeToQualifiedIds(cfg, token);
    const build = () => buildChain(modelSpec, taskType, cfg, modelIndex, { vision, allowedIds });
    try {
      chain = build();
    } catch (e) {
      // 未知模型 → 即时拉取全渠道模型列表（10 分钟节流）后重试一次：新模型上架即刻可用
      if (cfg.gateway.autoSyncOnMiss !== false && /未知模型/.test(e.message)) {
        const r = await runModelSync(null, 'auto').catch(() => null);
        if (r && !r.throttled) {
          try {
            chain = build();
            log(`⚡ 未知模型「${modelSpec}」触发即时同步后命中`);
          } catch (_) { /* 同步后仍未知 */ }
        }
      }
      if (!chain) {
        return json(res, 404, { error: { message: e.message + '（新上架模型可在管理台「渠道→同步上游模型」手动拉取）' } });
      }
    }
    if (!chain.length) {
      return json(res, 502, { error: { message: '无可用模型（请检查供应商配置或令牌模型范围）' } });
    }
    // weighted 策略：链路头部按权重随机分流（变体已显式指定排序意图，跳过随机）
    if (cfg.gateway.strategy === 'weighted' && !variant) {
      chain = weightedShuffle(chain, cfg.gateway.weightedPool);
    }
  }

  return runChain(chain, payload, { kind, taskType, token, stream: !!payload.stream, modelSpec: rawSpec, variant, cacheKey: cacheKeyStr,
    anthropic, chainOverride: !!chainOverride, routeGroup, req,
    client: req.headers['user-agent'] || '', ip: req.socket.remoteAddress || '' }, res);
}

// ---- Anthropic Messages 兼容层：请求转换 → 复用 chat 链路 → 响应转换回 Claude 格式 ----
// 支持 /v1/messages（Claude Code 等原生 Anthropic 工具直连网关）；system 顶层字段并入 messages
function anthropicToOpenAI(body) {
  const messages = [];
  if (body.system) {
    const sys = Array.isArray(body.system) ? body.system.map((b) => b.text || '').join('\n') : String(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }
  for (const message of body.messages || []) {
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    const parts = [];
    const toolCalls = [];
    const toolResults = [];
    for (const block of message.content) {
      if (block.type === 'text') parts.push({ type: 'text', text: block.text || '' });
      else if (block.type === 'image' && block.source?.type === 'base64') {
        parts.push({ type: 'image_url', image_url: { url: `data:${block.source.media_type || 'image/png'};base64,${block.source.data}` } });
      } else if (block.type === 'image' && block.source?.type === 'url') {
        parts.push({ type: 'image_url', image_url: { url: block.source.url } });
      } else if (block.type === 'tool_use') {
        toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input || {}) } });
      } else if (block.type === 'tool_result') {
        toolResults.push({ role: 'tool', tool_call_id: block.tool_use_id, content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '') });
      }
    }
    if (parts.length) {
      const content = parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts;
      messages.push({ role: message.role, content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    } else if (toolCalls.length) {
      messages.push({ role: 'assistant', content: null, tool_calls: toolCalls });
    }
    messages.push(...toolResults);
  }
  const out = { model: body.model || 'auto', messages, stream: !!body.stream, max_tokens: body.max_tokens || 512 };
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stop_sequences) out.stop = body.stop_sequences;
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input_schema || { type: 'object', properties: {} } } }));
    const choice = body.tool_choice;
    if (choice?.type === 'any') out.tool_choice = 'required';
    else if (choice?.type === 'tool') out.tool_choice = { type: 'function', function: { name: choice.name } };
    else if (choice?.type === 'auto') out.tool_choice = 'auto';
    else if (choice?.type === 'none') out.tool_choice = 'none';
  }
  return out;
}

function openAIToAnthropic(data) {
  const choice = (data.choices || [])[0] || {};
  const msg = choice.message || {};
  const usage = data.usage || {};
  const content = [];
  if (msg.content) content.push({ type: 'text', text: msg.content });
  for (const call of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(call.function?.arguments || '{}'); } catch (_) { input = { value: call.function?.arguments || '' }; }
    content.push({ type: 'tool_use', id: call.id, name: call.function?.name || 'tool', input });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: data.id || 'msg_gateway',
    type: 'anthropic_message' in data ? data.type : 'message',
    role: 'assistant',
    model: data.model,
    content,
    stop_reason: choice.finish_reason === 'length' ? 'max_tokens' : choice.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn',
    usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
    gateway: data.gateway,
  };
}

// ---------------- /v1/messages（Anthropic 兼容） ----------------
async function handleAnthropicMessages(req, res, token, master = false) {
  let body;
  try {
    body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024);
  } catch (e) {
    return json(res, 400, { error: { type: 'invalid_request_error', message: '请求体解析失败: ' + e.message } });
  }
  try { validateAnthropicPayload(body); }
  catch (e) { return json(res, 400, { error: { type: 'invalid_request_error', message: e.message } }); }
  const openaiPayload = anthropicToOpenAI(body);
  if (!openaiPayload.messages.length) {
    return json(res, 400, { error: { type: 'invalid_request_error', message: 'messages 不能为空' } });
  }
  return runChatCompletion(req, res, openaiPayload, token, { kind: 'chat', anthropic: true, master });
}

// ---------------- /v1/embeddings ----------------
async function handleEmbeddings(req, res, token) {
  let payload;
  try {
    payload = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024);
  } catch (e) {
    return json(res, 400, { error: { message: '请求体解析失败: ' + e.message } });
  }
  try { validateEmbeddingPayload(payload); }
  catch (e) { return json(res, 400, { error: { message: e.message, type: 'invalid_request_error' } }); }
  const modelSpec = resolveAlias(payload.model || 'auto');
  let chain;
  try {
    const allowedIds = tokensLib.scopeToQualifiedIds(cfg, token);
    chain = buildEmbeddingChain(modelSpec, cfg, modelIndex, { allowedIds });
  } catch (e) {
    return json(res, 404, { error: { message: e.message } });
  }
  if (!chain.length) {
    return json(res, 502, { error: { message: token ? '令牌模型范围内无可用 embedding 模型' : '无可用 embedding 模型（请在渠道配置中添加 type:"embedding" 的模型）' } });
  }
  return runChain(chain, payload, { kind: 'embeddings', taskType: 'embedding', token, stream: false, modelSpec,
    req, client: req.headers['user-agent'] || '', ip: req.socket.remoteAddress || '' }, res);
}

// ---------------- /v1/models ----------------
function handleModels(req, res) {
  const data = [];
  // auto 伪模型 + 变体：智能路由入口（网关特色）
  const VARIANT_DESC = {
    fast: '按 p50 实测延迟升序，最快模型优先',
    cheap: '免费模型优先',
    offline: '只走无按天免费日限的渠道',
  };
  data.push({
    id: 'auto',
    object: 'model',
    owned_by: 'model-gateway',
    gateway: { qualifiedId: 'auto', free: true, smartRouter: true, description: '智能路由：按任务类型自动选择模型' },
  });
  for (const v of AUTO_VARIANTS) {
    data.push({
      id: `auto:${v}`,
      object: 'model',
      owned_by: 'model-gateway',
      gateway: { qualifiedId: `auto:${v}`, free: true, smartRouter: true, variant: v, description: VARIANT_DESC[v] },
    });
  }
  const seen = new Set(['auto', ...AUTO_VARIANTS.map((v) => `auto:${v}`)]);
  // 自定义路由组伪模型：model = "group:<id>" 直接圈定调用范围
  for (const g of cfg.routeGroups || []) {
    data.push({
      id: `group:${g.id}`,
      object: 'model',
      owned_by: 'model-gateway',
      gateway: { qualifiedId: `group:${g.id}`, free: true, routeGroup: true, name: g.name, models: (g.models || []).length, description: `路由组「${g.name}」：${(g.models || []).length} 个模型范围内路由` },
    });
  }
  const push = (id, p, m, qualified) => {
    if (seen.has(id)) return;
    seen.add(id);
    data.push({
      id,
      object: 'model',
      owned_by: p.displayName || p.name,
      gateway: {
        qualifiedId: `${p.name}/${m.id}`,
        qualified: !!qualified,
        free: isFreeModel(m),
        type: m.type || 'chat',
        context: m.context || null,
        maxOutput: m.output || null,
        vision: !!m.vision,
        tags: m.tags || [],
      },
    });
  };
  for (const p of cfg.providers) {
    if (!p.enabled) continue;
    for (const m of p.models || []) {
      push(m.id, p, m, false);           // 裸 id（首个启用供应商）
      push(`${p.name}/${m.id}`, p, m, true); // qualified id 也列出，方便精确选择
    }
  }
  json(res, 200, { object: 'list', data });
}

function adminSecurityHeaders(contentType = 'application/json; charset=utf-8') {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Vary': 'Cookie',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  };
}
function redirect(res, location, headers = {}) {
  res.writeHead(303, { Location: location, ...headers });
  res.end();
}
async function handleAdminLoginPost(req, res) {
  if (!cfg.gateway.allowRemoteAdmin && !isLocal(req)) return json(res, 403, { error: '管理台仅限本机访问' });
  const address = req.socket.remoteAddress || 'unknown';
  try { loginLimiter.assertAllowed(address); }
  catch (error) {
    if (error instanceof LoginRateLimitError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
      return json(res, 429, { error: '登录尝试过于频繁，请稍后再试' });
    }
    throw error;
  }
  let form;
  try { form = new URLSearchParams((await readRequestBody(req, 64 * 1024)).toString('utf8')); }
  catch (_) { return json(res, 400, { error: '登录请求无效' }); }
  const token = form.get('token') || '';
  const next = sanitizeNextPath(form.get('next'));
  if (!safeEqual(token, cfg.gateway.adminToken)) {
    loginLimiter.recordFailure(address);
    const html = fs.readFileSync(path.join(__dirname, 'public', 'login.html'), 'utf8')
      .replace('管理员 Token', '管理员 Token（凭据无效）');
    res.writeHead(401, adminSecurityHeaders('text/html; charset=utf-8'));
    return res.end(html);
  }
  loginLimiter.reset(address);
  const session = adminSessions.create(adminTokenFingerprint(cfg.gateway.adminToken));
  redirect(res, next, { 'Set-Cookie': serializeAdminSessionCookie(session.cookieValue, { socket: req.socket }) });
}
// ---- 登录页 · 修改 Token（需验证当前 Token） ----
// 登录页渲染。mode='admin' 显示 Token 登录（仅本机可见入口）；
// mode='user' 显示账户池用户登录。非本机一律 user 模式——远程不暴露管理员入口。
function renderLoginPage(res, status, { title, heading, message, form = 'login', mode = null } = {}, extra = {}) {
  const local = mode === 'admin';
  const file = form === 'change' ? 'login-change.html'
    : form === 'reset' ? 'login-reset.html'
    : form === 'user' ? 'login-user.html'
    : form === 'user-change' ? 'login-user-change.html'
    : form === 'user-reset' ? 'login-user-reset.html'
    : 'login.html';
  let html = fs.readFileSync(path.join(__dirname, 'public', file), 'utf8');
  if (title) html = html.replace(/<title>[^<]*<\/title>/, `<title>${title} · Model Gateway</title>`);
  if (heading) html = html.replace(/<h1 id="[a-z-]*title">[^<]*<\/h1>/, `<h1 id="login-title">${heading}</h1>`);
  if (message) {
    // 会话结束提示用中性样式（form-notice），真正的错误才用红色（form-error）
    const cls = /^上次会话已结束/.test(message) ? 'form-notice' : 'form-error';
    html = html.replace('</header>', `<p class="${cls}" role="status">${message}</p></header>`);
  }
  // 恢复指引页：页面禁用脚本（script-src 'none'），因此由服务端直接填入本机真实配置路径
  if (form === 'reset') {
    html = html.replace(/<p class="path" id="cfgpath">[^<]*<\/p>/, `<p class="path" id="cfgpath">${CONFIG_PATH}</p>`);
  }
  // 管理员入口仅本机可见：远程把管理员登录表单与相关链接整段移除，只留用户登录
  // 注意：只作用于登录页（login.html / login-change / login-reset 是管理员专用），
  // 用户自己的页面（user-*）本身就不含管理员入口，无需剥离
  if (!local && form === 'login') {
    html = html.replace(/<form id="login-form"[\s\S]*?<\/form>/i, '');
    html = html.replace(/<nav\b[^>]*aria-label="其他操作">[\s\S]*?<\/nav>/i, '');
  }
  if (!local && form === 'change') {
    // 远程不提供管理员 Token 改密入口
    html = html.replace(/<form\b[^>]*id="change-form"[\s\S]*?<\/form>/i, '');
  }
  if (!local && form === 'reset') {
    html = html.replace(/<ol class="steps">[\s\S]*?<\/ol>/i, '');
  }
  // 强制改密模式：注入票据、隐藏身份字段、给出明确提示
  if (extra && extra.ticket) {
    html = html.replace('</form>', `<input type="hidden" name="ticket" value="${extra.ticket}"></form>`);
    if (extra.username) {
      html = html.replace(/(<input\b[^>]*\bid="username"[^>]*>)/i,
        '$1<input type="hidden" name="username" value="' + extra.username + '">');
    }
    // 票据已由服务端验明身份，当前密码与用户名字段不再需要用户填
    html = html.replace(/\s*<label for="current">[\s\S]*?id="current"[\s\S]*?>/i, '');
    html = html.replace(/\s*<label for="username">[\s\S]*?id="username"[\s\S]*?>/i, '');
    html = html.replace('</header>', `<p class="form-notice" role="status">管理员要求你先修改初始密码，改完即可进入工作台${extra.username ? `（账户：${extra.username}）` : ''}。</p></header>`);
    html = html.replace('<h1 id="change-title">修改用户密码</h1>', '<h1 id="change-title">请先修改密码</h1>');
  }
  res.writeHead(status, adminSecurityHeaders('text/html; charset=utf-8'));
  res.end(html);
}

async function handleAdminChangePost(req, res) {
  if (!cfg.gateway.allowRemoteAdmin && !isLocal(req)) return json(res, 403, { error: '管理台仅限本机访问' });
  const address = req.socket.remoteAddress || 'unknown';
  // 复用登录限流：防止暴力猜旧 Token
  try { loginLimiter.assertAllowed(address); }
  catch (error) {
    if (error instanceof LoginRateLimitError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
      return renderLoginPage(res, 429, { title: '修改 Token', form: 'change', mode: 'admin', message: '尝试过于频繁，请稍后再试' });
    }
    throw error;
  }

  let form;
  try { form = new URLSearchParams((await readRequestBody(req, 64 * 1024)).toString('utf8')); }
  catch (_) { return renderLoginPage(res, 400, { title: '修改 Token', form: 'change', mode: 'admin', message: '请求无效' }); }

  const current = form.get('current') || '';
  const next = form.get('token') || '';
  const nextConfirm = form.get('confirm') || ''; // 避开 confirm 这个全局函数名
  const nextPath = sanitizeNextPath(form.get('next'));
  const fail = (msg) => renderLoginPage(res, 400, { title: '修改管理员 Token', form: 'change', mode: 'admin', message: msg });

  if (!safeEqual(current, cfg.gateway.adminToken)) {
    loginLimiter.recordFailure(address);
    return fail('当前 Token 不正确');
  }
  if (next.length < 16 || next.length > 512) return fail('新 Token 长度必须为 16-512 个字符');
  if (next !== nextConfirm) return fail('两次输入的新 Token 不一致');
  if (safeEqual(next, cfg.gateway.adminToken)) return fail('新 Token 不能与当前值相同');
  const weak = findWeakCredentials({ gateway: { adminToken: next } });
  if (weak.length) return fail('新 Token 强度不足：需 ≥16 位、字符种类 ≥5 种、不得以 admin/password/token 等开头');

  loginLimiter.reset(address);
  cfg.gateway.adminToken = next;
  persistConfig();
  adminSessions.revokeAll(); // 旧 Token 签发的会话全部失效
  log('🔑 管理员 Token 已通过登录页修改，旧会话全部撤销');
  notify.send('admin_token_rotated', '🔑 管理员 Token 已更新', '通过登录页修改，其他设备需重新登录', { key: 'admin_token_rotated' });
  // 直接用新 Token 登录，省去再输一次
  const session = adminSessions.create(adminTokenFingerprint(cfg.gateway.adminToken));
  redirect(res, nextPath, { 'Set-Cookie': serializeAdminSessionCookie(session.cookieValue, { socket: req.socket }) });
}

// ---- 用户登录 ----
async function handleUserLoginPost(req, res) {
  // 用户登录允许远程（本机无需 allowRemoteAdmin），但整体仍受配置开关约束
  if (!cfg.gateway.remoteConsoleEnabled && !isLocal(req)) {
    return renderLoginPage(res, 403, { form: 'user', mode: 'user', message: '远程工作台未启用' });
  }
  const address = req.socket.remoteAddress || 'unknown';
  try { userLimiter.assertAllowed(address); }
  catch (error) {
    if (error instanceof LoginRateLimitError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
      return renderLoginPage(res, 429, { form: 'user', mode: 'user', message: '尝试过于频繁，请稍后再试' });
    }
    throw error;
  }
  let form;
  try { form = new URLSearchParams((await readRequestBody(req, 64 * 1024)).toString('utf8')); }
  catch (_) { return renderLoginPage(res, 400, { form: 'user', mode: 'user', message: '请求无效' }); }

  const username = form.get('username') || '';
  const password = form.get('password') || '';
  const nextPath = sanitizeNextPath(form.get('next'));
  const result = userStore.verify(username, password);

  if (!result.ok) {
    userLimiter.recordFailure(address);
    const message = {
      'no-such-user': '用户名或密码不正确',
      'bad-credentials': '用户名或密码不正确',
      disabled: '该账户已被禁用，请联系管理员',
      locked: `账户已临时锁定，请 ${Math.ceil((result.retryAfterSeconds || 60) / 60)} 分钟后再试`,
    }[result.reason] || '用户名或密码不正确';
    return renderLoginPage(res, result.reason === 'locked' ? 429 : 401, { form: 'user', mode: 'user', message });
  }

  userLimiter.reset(address);
  const account = (Array.isArray(cfg.users) ? cfg.users : []).find((u) => u.id === result.user.id);
  const session = adminSessions.create({
    fingerprint: userFingerprint(account),
    principal: 'user',
    userId: account.id,
    username: account.username,
    role: account.role === 'admin' ? 'admin' : 'user',
  });
  log(`👤 用户登录成功：${account.username}（${account.role}） from ${address}`);
  // 管理员要求首次登录改密：先不放行，带一次性凭证跳到改密页改完才能进工作台。
  // 凭证与"用户名+当前密码"绑定且一次性消费，避免单纯拿到 URL 就改密。
  if (account.mustChangePassword) {
    const ticket = crypto.createHmac('sha256', cfg.gateway.adminToken)
      .update(`${account.id}:${Date.now()}`)
      .digest('base64url');
    mustChangeTickets.set(ticket, { userId: account.id, username: account.username, at: Date.now() });
    if (mustChangeTickets.size > 200) {
      const oldest = [...mustChangeTickets.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      mustChangeTickets.delete(oldest[0]);
    }
    return redirect(res, `/admin/login/user/change?required=1&t=${encodeURIComponent(ticket)}`);
  }
  redirect(res, nextPath, { 'Set-Cookie': serializeAdminSessionCookie(session.cookieValue, { socket: req.socket }) });
}

// ---- 用户修改密码（需当前密码） ----
async function handleUserChangePost(req, res) {
  if (!cfg.gateway.remoteConsoleEnabled && !isLocal(req)) {
    return renderLoginPage(res, 403, { form: 'user-change', mode: 'user', message: '远程工作台未启用' });
  }
  const address = req.socket.remoteAddress || 'unknown';
  try { userLimiter.assertAllowed(address); }
  catch (error) {
    if (error instanceof LoginRateLimitError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
      return renderLoginPage(res, 429, { form: 'user-change', mode: 'user', message: '尝试过于频繁，请稍后再试' });
    }
    throw error;
  }
  let form;
  try { form = new URLSearchParams((await readRequestBody(req, 64 * 1024)).toString('utf8')); }
  catch (_) { return renderLoginPage(res, 400, { form: 'user-change', mode: 'user', message: '请求无效' }); }

  const username = form.get('username') || '';
  const current = form.get('current') || '';
  const next = form.get('token') || '';
  const nextConfirm = form.get('confirm') || '';
  const nextPath = sanitizeNextPath(form.get('next'));
  const ticket = form.get('ticket') || '';
  const fail = (msg, code = 400) => renderLoginPage(res, code, { form: 'user-change', mode: 'user', message: msg });

  // 强制改密票据：登录时签发，持有即可改密（免重复输当前密码），一次性消费、10 分钟过期
  let ticketUser = null;
  if (ticket) {
    const entry = mustChangeTickets.get(ticket);
    if (!entry || Date.now() - entry.at > 10 * 60 * 1000) {
      mustChangeTickets.delete(ticket);
      return fail('改密凭证已失效，请重新登录', 401);
    }
    const account = (Array.isArray(cfg.users) ? cfg.users : []).find((u) => u.id === entry.userId);
    if (!account || account.enabled === false) return fail('账户不存在或已被禁用', 403);
    ticketUser = { id: account.id, username: account.username };
  }

  // 票据路径免验当前密码；常规路径必须过登录校验（同一套失败锁定）
  const verified = ticketUser
    ? { ok: true, user: ticketUser }
    : userStore.verify(username, current);
  if (!verified.ok) {
    userLimiter.recordFailure(address);
    const msg = verified.reason === 'locked'
      ? `账户已临时锁定，请 ${Math.ceil((verified.retryAfterSeconds || 60) / 60)} 分钟后再试`
      : '当前密码不正确';
    return fail(msg, verified.reason === 'locked' ? 429 : 401);
  }
  if (next !== nextConfirm) return fail('两次输入的新密码不一致');
  if (next.length < 12) return fail('新密码至少 12 个字符');

  // 票据模式已由票据本身完成身份验证，无需再验当前密码
  const changed = userStore.changePassword(verified.user.id, next, { requireCurrent: ticketUser ? null : current });
  if (changed.error) return fail(changed.error);
  if (ticket) mustChangeTickets.delete(ticket); // 一次性消费
  // 改密后该用户所有旧会话立即失效（指纹含密码哈希）
  markSessionRevoked(verified.user.id, '密码已修改，所有旧会话已失效');
  const revoked = adminSessions.revokeByUserId(verified.user.id);
  log(`👤 用户密码已修改：${verified.user.username}（撤销 ${revoked} 个旧会话）`);
  notify.send('user_password_changed', '👤 用户密码已修改', `账户 ${verified.user.username} 的密码已更新，旧会话已撤销`, { key: `user_pwd:${verified.user.username}` });
  // 改密成功后直接用新密码登录
  const account = (Array.isArray(cfg.users) ? cfg.users : []).find((u) => u.id === verified.user.id);
  const session = adminSessions.create({
    fingerprint: userFingerprint(account),
    principal: 'user', userId: account.id, username: account.username,
    role: account.role === 'admin' ? 'admin' : 'user',
  });
  redirect(res, nextPath, { 'Set-Cookie': serializeAdminSessionCookie(session.cookieValue, { socket: req.socket }) });
}

const ADMIN_ASSET_FILES = new Map([
  ['/admin/assets/login.css', { file: 'assets/login.css', type: 'text/css; charset=utf-8', public: true }],
  ['/admin/assets/admin.css', { file: 'assets/admin.css', type: 'text/css; charset=utf-8' }],
  ['/admin/assets/admin-core.js', { file: 'assets/admin-core.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-runtime.js', { file: 'assets/admin-runtime.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-dashboard.js', { file: 'assets/admin-dashboard.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-providers.js', { file: 'assets/admin-providers.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-catalog.js', { file: 'assets/admin-catalog.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-tokens-logs.js', { file: 'assets/admin-tokens-logs.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-routing.js', { file: 'assets/admin-routing.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-settings-playground.js', { file: 'assets/admin-settings-playground.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-promotions.js', { file: 'assets/admin-promotions.js', type: 'text/javascript; charset=utf-8' }],
  ['/admin/assets/admin-boot.js', { file: 'assets/admin-boot.js', type: 'text/javascript; charset=utf-8' }],
]);
function serveAdminAsset(req, res, pathname) {
  const asset = ADMIN_ASSET_FILES.get(pathname);
  if (!asset) return false;
  if (!['GET', 'HEAD'].includes(req.method)) { json(res, 405, { error: '方法不允许' }); return true; }
  // 用 .ok 而非 .via==='session'：账户池用户会话的 via 是 'user-session'，
  // 写成后者会把只读用户判为未登录 → 资源 401 + /admin 重定向循环
  if (!asset.public && !authenticateAdmin(req).ok) { json(res, 401, { error: '需要管理员登录' }); return true; }
  const filePath = path.join(__dirname, 'public', asset.file);
  const data = fs.readFileSync(filePath);
  const etag = `"${crypto.createHash('sha256').update(data).digest('hex')}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }); res.end(); return true; }
  res.writeHead(200, {
    'Content-Type': asset.type, 'Cache-Control': 'no-cache', ETag: etag,
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') res.end(); else res.end(data);
  return true;
}
async function handleAdmin(req, res, pathname) {
  if (!cfg.gateway.allowRemoteAdmin && !isLocal(req)) return json(res, 403, { error: '管理台仅限本机访问' });
  if (pathname.startsWith('/admin/assets/')) {
    serveAdminAsset(req, res, pathname);
    return;
  }
  if (req.method === 'GET' && pathname === '/admin/login') {
    if (authenticateAdmin(req).ok) return redirect(res, '/admin');
    // 会话被撤销时带 reason 回来，登录页明确告知原因（而非"莫名掉线"）
    const reason = new URL(req.url, 'http://x').searchParams.get('reason') || '';
    const note = reason ? { message: `上次会话已结束：${reason}` } : {};
    // 本机：管理员 Token 登录 + 用户登录两个入口都展示
    // 远程：只展示用户登录，管理员入口整段移除（不暴露 Token 登录面）
    if (isLocal(req)) {
      return renderLoginPage(res, 200, { mode: 'admin', ...note });
    }
    if (cfg.gateway.remoteConsoleEnabled) {
      return renderLoginPage(res, 200, { mode: 'user', ...note });
    }
    return json(res, 403, { error: '远程工作台未启用' });
  }
  if (req.method === 'POST' && pathname === '/admin/login') return handleAdminLoginPost(req, res);
  // ---- 用户登录体系 ----
  if (req.method === 'GET' && pathname === '/admin/login/user') {
    if (authenticateAdmin(req).ok) return redirect(res, '/admin');
    return renderLoginPage(res, 200, { title: '用户登录', form: 'user', mode: 'user' });
  }
  if (req.method === 'POST' && pathname === '/admin/login/user') return handleUserLoginPost(req, res);
  if (req.method === 'GET' && pathname === '/admin/login/user/change') {
    const q = new URL(req.url, 'http://x').searchParams;
    const ticket = q.get('t') || '';
    const required = q.get('required') === '1';
    if (required && !ticket) return redirect(res, '/admin/login/user');
    return renderLoginPage(res, 200, { title: '修改用户密码', form: 'user-change', mode: 'user' }, { ticket, required, username: ticketUserName(ticket) });
  }
  if (req.method === 'POST' && pathname === '/admin/login/user/change') return handleUserChangePost(req, res);
  if (req.method === 'GET' && pathname === '/admin/login/user/reset') {
    return renderLoginPage(res, 200, { title: '找回密码', form: 'user-reset', mode: 'user' });
  }
  if (req.method === 'GET' && pathname === '/admin/login/change') {
    if (!cfg.gateway.allowRemoteAdmin && !isLocal(req)) return json(res, 403, { error: '管理台仅限本机访问' });
    return renderLoginPage(res, 200, { title: '修改管理员 Token', form: 'change', mode: 'admin' });
  }
  if (req.method === 'POST' && pathname === '/admin/login/change') return handleAdminChangePost(req, res);
  if (req.method === 'GET' && pathname === '/admin/login/reset') {
    if (!cfg.gateway.allowRemoteAdmin && !isLocal(req)) return json(res, 403, { error: '管理台仅限本机访问' });
    return renderLoginPage(res, 200, { title: '恢复管理员 Token', form: 'reset', mode: 'admin' });
  }
  if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
    // 同上：用 .ok 判断，否则只读用户会被判未登录 → 与 /admin/login 互相重定向成循环
    if (!authenticateAdmin(req).ok) return redirect(res, '/admin/login?next=%2Fadmin');
    const html = fs.readFileSync(path.join(__dirname, 'public', 'admin.html'), 'utf8');
    res.writeHead(200, adminSecurityHeaders('text/html; charset=utf-8'));
    return res.end(html);
  }
  if (pathname.startsWith('/admin/api/')) {
    const auth = authenticateAdmin(req);
    if (!auth.ok) {
      // 若该会话刚被撤销（改密/禁用/删除/角色变更），回传具体原因供前端提示，
      // 避免用户只看到"掉线"却不知道为什么
      const sessionCookie = parseAdminSessionCookie(req.headers.cookie || '');
      const revokedReason = takeRevokedReason(sessionCookie ? sessionCookie.id : null);
      return json(res, 401, { error: revokedReason || '需要管理员登录' });
    }
    // 角色闸门：账户池"普通用户"只读。账号管理本身就要求 admin，故统一在此拦截
    // 全部非只读方法，避免新增接口漏加权限判断（越小权限原则）。
    // 例外：/admin/api/me 与 /admin/api/logout 属任何登录者可用。
    const readOnly = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const anyPrincipal = pathname === '/admin/api/me' || pathname === '/admin/api/auth/logout';
    if (!readOnly && !anyPrincipal && auth.role !== 'admin') {
      return json(res, 403, { error: '该操作需要管理员权限', role: auth.role });
    }
    // CSRF：基于 Cookie 的会话（管理员与用户）都需校验来源；
    // 仅 x-admin-token 头部方式（无 Cookie 可被跨站借用）豁免
    if (!readOnly && auth.via !== 'token') {
      try { assertCsrfRequest(req); }
      catch (_) { return json(res, 403, { error: '请求来源校验失败' }); }
    }
    if (req.method === 'GET' && pathname === '/admin/api/runtime') {
      const snapshot = runtimeSnapshot.snapshot();
      return json(res, 200, {
        ...snapshot,
        process: {
          version: PACKAGE_VERSION, pid: process.pid, nodeVersion: process.version,
          uptimeSec: Math.floor(process.uptime()), configGeneration, draining: shuttingDown,
          rssBytes: process.memoryUsage().rss, heapUsedBytes: process.memoryUsage().heapUsed,
        },
        sessions: adminSessions.health(),
      });
    }
    if (req.method === 'GET' && pathname === '/admin/api/alerts') {
      return json(res, 200, { alerts: runtimeSnapshot.snapshot().alerts, generatedAt: Date.now() });
    }
    // 路由组引用审计：?refresh=1 立即重算，否则返回同步时的结果
    if (req.method === 'GET' && pathname === '/admin/api/route-groups/audit') {
      const q = new URL(req.url, 'http://localhost').searchParams;
      const report = q.get('refresh') === '1' ? auditRouteGroups() : getRouteGroupAudit();
      return json(res, 200, { groups: report, broken: report.filter((r) => r.missing.length).length });
    }
    if (pathname === '/admin/api/auth/session' && req.method === 'GET') {
      return json(res, 200, { authenticated: true, via: auth.via, expiresAt: auth.session?.absoluteExpiresAt || null });
    }
    if (pathname === '/admin/api/auth/logout' && req.method === 'POST') {
      const cookie = parseAdminSessionCookie(req.headers.cookie || '');
      if (cookie) adminSessions.logout({ id: cookie.id, token: cookie.token }, undefined, adminTokenFingerprint(cfg.gateway.adminToken));
      return redirect(res, '/admin/login', { 'Set-Cookie': clearAdminSessionCookie({ socket: req.socket }) });
    }
  } else {
    return json(res, 404, { error: '未知管理路径' });
  }

  // ---- 状态总览 ----
  if (req.method === 'GET' && pathname === '/admin/api/state') {
    const s = quota.getSummary();
    return json(res, 200, {
      configPath: CONFIG_PATH,
      version: PACKAGE_VERSION,
      gateway: {
        port: cfg.gateway.port,
        uptimeSec: Math.floor(process.uptime()),
        apiKeyMasked: maskKey(cfg.gateway.apiKey),
        requestTimeoutMs: cfg.gateway.requestTimeoutMs,
        strategy: cfg.gateway.strategy,
        weightedPool: cfg.gateway.weightedPool,
        autoBanThreshold: cfg.gateway.autoBanThreshold,
        autoBanMinutes: cfg.gateway.autoBanMinutes,
        allowRemoteAdmin: cfg.gateway.allowRemoteAdmin,
        webhookUrl: cfg.gateway.webhookUrl || '',
        replay: !!cfg.gateway.replay,
        host: cfg.gateway.host,
        streamIdleTimeoutMs: cfg.gateway.streamIdleTimeoutMs,
        modelSyncHours: cfg.gateway.modelSyncHours,
        priceSyncHours: cfg.gateway.priceSyncHours,
        autoSyncOnMiss: cfg.gateway.autoSyncOnMiss !== false,
        cache: cfg.gateway.cache !== false,
        configGeneration,
      },
      providers: buildProvidersState(cfg, s, {
        maskKey,
        isFreeModel,
        getOfficialQuota: (name) => quota.getOfficialQuota(name),
        getCooldown: (name) => quota.getCooldown(name),
        getBan: (name) => quota.getBan(name),
      }),
      chains: cfg.chains,
      aliases: cfg.aliases || {},
      tokens: listTokensForAdmin(),
      recentHistory: s.history.slice(-30).reverse().map((entry) => ({ ...entry, replayAvailable: replayStore.available(entry.ts) })),
      syncStatus: quota.getSyncStatus(),
      // 近 7 天新模型（首页横幅）：仅采信带来源与可信度标记的供应商日期，
      // 实时判断而非同步发现时间；无法核实的渠道由 launchProviders 标注。
      // 读取后台维护的快照（stale-while-revalidate），不在轮询路径上等网络。
      ...launchSnapshots.recent,
      launchFeedMeta: { refreshing: launchRefreshMeta.refreshing, lastError: launchRefreshMeta.lastError, updatedAt: launchRefreshMeta.updatedAt },
      snapshotAge: pricingSnapshotAge(),
    });
  }

  // ---- 成本报表：state.days 按模型 token 用量 × 渠道官方价（USD/M tokens）----
  if (req.method === 'GET' && pathname === '/admin/api/costs') {
    const urlObj2 = new URL(req.url, 'http://x');
    const days = Math.min(90, Math.max(1, Number(urlObj2.searchParams.get('days')) || 30));
    const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const allDays = quota.exportDays ? quota.exportDays(cutoff) : null;
    if (!allDays) return json(res, 200, { days, byProvider: {}, totalUsd: 0, note: 'quota.exportDays 未实现' });
    return json(res, 200, { days, ...buildCostReport(allDays, cfg, modelIndex, calcCostUsd) });
  }

  // ---- 数据看板 ----
  if (req.method === 'GET' && pathname === '/admin/api/metrics') {
    // 健康指标：滑动窗口（30 分钟）内的成功率/延迟分位/健康分 + 每小时趋势快照
    return json(res, 200, { metrics: metrics.snapshot(), trends: metrics.getTrends() });
  }

  if (req.method === 'GET' && pathname === '/admin/api/stats') {
    let disk = {};
    try { disk = JSON.parse(fs.readFileSync(quota.STATE_PATH, 'utf-8')); } catch (_) {}
    return json(res, 200, buildStats(disk, listTokensForAdmin()));
  }

  // ---- 请求日志 ----
  if (req.method === 'GET' && pathname === '/admin/api/logs') {
    const q = new URL(req.url, 'http://localhost').searchParams;
    const limit = Math.min(Number(q.get('limit')) || 100, 500);
    const filter = q.get('filter');
    let rows = quota.getSummary().history;
    // getSummary 只给 50 条，这里直接读全量历史
    rows = fullHistory();
    if (filter === 'ok') rows = rows.filter((r) => r.ok);
    if (filter === 'fail') rows = rows.filter((r) => !r.ok);
    return json(res, 200, { logs: rows.slice(-limit).reverse().map((entry) => ({ ...entry, replayAvailable: replayStore.available(entry.ts) })) });
  }

  // ---- 请求/响应回放（gateway.replay 开启时有数据） ----
  if (req.method === 'GET' && pathname.startsWith('/admin/api/replay/')) {
    const ts = Number(pathname.slice('/admin/api/replay/'.length));
    const rec = replayStore.get(ts);
    if (!rec) return json(res, 404, { error: '回放数据不存在（网关重启后内存清空，或未开启 gateway.replay）' });
    return json(res, 200, rec);
  }

  // ---- 供应商管理 ----
  if (req.method === 'POST' && pathname === '/admin/api/providers') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    if (!body.name || !body.baseURL) return json(res, 400, { error: 'name 与 baseURL 必填' });
    const existing = cfg.providers.find((p) => p.name === body.name);
    if (existing) {
      // 模型表单可能省略同步字段（priceSource/promo/releasedAt），按 id 从旧条目回补，
      // 避免一次保存抹掉文档站同步结果（纯函数实现见 lib/server/admin-projections.js）
      const mergedModels = mergeProviderModels(body.models, existing.models);
      // Key 池持久化：body.keys 提交了才更新（数组=用户编辑过），主 apiKey 始终入池首位（与 loadConfig 合并规则一致）
      const incomingKeys = Array.isArray(body.keys) ? body.keys.map((k) => String(k).trim()).filter(Boolean) : null;
      const effApiKey = body.apiKey || existing.apiKey;
      const nextKeys = incomingKeys
        ? [...new Set([effApiKey, ...incomingKeys].filter(Boolean))]
        : (existing.keys || [effApiKey].filter(Boolean));
      Object.assign(existing, {
        displayName: body.displayName || existing.displayName,
        baseURL: body.baseURL,
        apiKey: effApiKey,
        enabled: body.enabled !== false,
        weight: body.weight != null ? Number(body.weight) : (existing.weight || 1),
        dailyLimit: body.dailyLimit ?? existing.dailyLimit ?? null,
        minIntervalMs: body.minIntervalMs ?? existing.minIntervalMs ?? 300,
        tpmLimit: body.tpmLimit != null ? Number(body.tpmLimit) : (existing.tpmLimit || null),
        tpdLimit: body.tpdLimit != null ? Number(body.tpdLimit) : (existing.tpdLimit || null),
        models: mergedModels,
        keys: nextKeys,
        ...(body.docs ? { docs: body.docs } : {}),
      });
    } else {
      const newKey = body.apiKey || '';
      cfg.providers.push({
        name: body.name,
        displayName: body.displayName || body.name,
        baseURL: body.baseURL,
        apiKey: newKey,
        enabled: body.enabled !== false,
        weight: body.weight != null ? Number(body.weight) : 1,
        dailyLimit: body.dailyLimit ?? null,
        minIntervalMs: body.minIntervalMs ?? 300,
        tpmLimit: body.tpmLimit != null ? Number(body.tpmLimit) : null,
        tpdLimit: body.tpdLimit != null ? Number(body.tpdLimit) : null,
        models: body.models || [],
        keys: [...new Set([newKey, ...(Array.isArray(body.keys) ? body.keys : [])].filter(Boolean))],
        ...(body.docs ? { docs: body.docs } : {}),
      });
    }
    persistConfig();
    modelIndex = buildModelIndex(cfg);
    log(`⚙ 供应商已保存: ${body.name}`);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname.startsWith('/admin/api/providers/delete/')) {
    const name = decodeURIComponent(pathname.split('/').pop());
    cfg.providers = cfg.providers.filter((p) => p.name !== name);
    persistConfig();
    modelIndex = buildModelIndex(cfg);
    log(`⚙ 供应商已删除: ${name}`);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname.startsWith('/admin/api/providers/toggle/')) {
    const name = decodeURIComponent(pathname.split('/').pop());
    const p = cfg.providers.find((x) => x.name === name);
    if (!p) return json(res, 404, { error: '未找到供应商' });
    p.enabled = !p.enabled;
    persistConfig();
    modelIndex = buildModelIndex(cfg);
    log(`⚙ 供应商 ${name} 已${p.enabled ? '启用' : '禁用'}`);
    return json(res, 200, { ok: true, enabled: p.enabled });
  }

  // 连通性测试（成功后清除禁用/冷却）
  if (req.method === 'POST' && pathname.startsWith('/admin/api/test/')) {
    const name = decodeURIComponent(pathname.split('/').pop());
    const p = cfg.providers.find((x) => x.name === name);
    if (!p) return json(res, 404, { error: '未找到供应商' });
    let body = {};
try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024, { allowEmpty: true }); } catch (_) {}
const probeModel = body.model ? (p.models || []).find((m) => m.id === body.model) : (p.models || [])[0];
    if (!probeModel) return json(res, 400, { error: '该供应商未配置模型' });
    const entry = modelIndex.byQualified.get(`${p.name}/${probeModel.id}`);
    if (!entry) return json(res, 400, { error: '模型索引缺失' });
    const t0 = Date.now();
    try {
      const upstream = await callUpstream(entry, {
        model: probeModel.id,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 8,
      }, { timeoutMs: 30000, localPort: cfg.gateway.port });
      if (upstream.statusCode < 400) {
        for await (const _ of upstream) break; // 丢弃响应体；随后销毁流，避免 keepAlive socket 滞留
      upstream.destroy?.();
        quota.clearBan(name);
        quota.recordCooldown(name, 0);
        return json(res, 200, { ok: true, latencyMs: Date.now() - t0, model: probeModel.id });
      }
      const detail = await readErrorDetail(upstream);
      return json(res, 200, { ok: false, status: upstream.statusCode, detail, model: probeModel.id });
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message, model: probeModel.id });
    }
  }

  // ---- 令牌管理 ----
  if (req.method === 'GET' && pathname === '/admin/api/tokens') {
    return json(res, 200, { tokens: listTokensForAdmin() });
  }
  if (req.method === 'POST' && pathname === '/admin/api/tokens') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    const r = tokensLib.upsertToken(cfg, body);
    if (r.error) return json(res, 400, { error: r.error });
    persistConfig();
    log(`⚙ 令牌已保存: ${r.token.name}`);
    return json(res, 200, { ok: true, token: { ...r.token, key: undefined, keyMasked: maskKey(r.token.key) }, key: r.token.key });
  }
  if (req.method === 'POST' && pathname.startsWith('/admin/api/tokens/delete/')) {
    const id = decodeURIComponent(pathname.split('/').pop());
    const ok = tokensLib.deleteToken(cfg, id);
    persistConfig();
    return json(res, 200, { ok });
  }
  if (req.method === 'POST' && pathname.startsWith('/admin/api/tokens/reset/')) {
    const id = decodeURIComponent(pathname.split('/').pop());
    quota.resetTokenUsage(id);
    return json(res, 200, { ok: true });
  }

  // ---- 链路保存（部分更新，不动密钥） ----
  if (req.method === 'POST' && pathname === '/admin/api/chains') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    if (!body.chains || typeof body.chains !== 'object') return json(res, 400, { error: 'chains 必须是对象' });
    cfg.chains = body.chains;
    persistConfig();
    log('⚙ 路由链路已保存');
    return json(res, 200, { ok: true });
  }

  // ---- 自定义路由组 CRUD：调用范围圈选 + 供应商 Key 池覆盖 ----
  // 每组：{ id, name, note, models: [qualifiedId...], keysByProvider?: { provider: [key,...] } }
  // 请求 model 填 "group:<id|名称>" 即限定在该组模型内路由；keysByProvider 覆盖该组请求的默认 Key 池
  // 旧 JSON 编辑接口继续使用 body.keys；操作式 keyOps 支持局部增删且永不回传掩码
  if (req.method === 'POST' && pathname === '/admin/api/providers/key-ops') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    const provider = cfg.providers.find((item) => item.name === body.provider);
    if (!provider) return json(res, 404, { error: '供应商不存在' });
    const current = new Set(provider.keys || [provider.apiKey].filter(Boolean));
    for (const key of body.add || []) if (typeof key === 'string' && key.trim()) current.add(key.trim());
    for (const id of body.removeIds || []) {
      const index = [...current].findIndex((key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) === id);
      if (index >= 0) current.delete([...current][index]);
    }
    if (body.clear === true) current.clear();
    const primary = provider.apiKey;
    provider.keys = [...new Set([primary, ...current].filter(Boolean))];
    persistConfig();
    return json(res, 200, { ok: true, keyCount: provider.keys.length });
  }

  if (pathname === '/admin/api/route-groups') {
    cfg.routeGroups = cfg.routeGroups || [];
    if (req.method === 'GET') {
      // 返回时 Key 全脱敏（编辑时按需回填原值由前端持有）；activeGroup 供前端标注启用中
      return json(res, 200, {
        groups: cfg.routeGroups.map((g) => ({ ...g, keysByProvider: maskKeyMap(g.keysByProvider) })),
        activeGroup: cfg.gateway.activeRouteGroup || null,
      });
    }
    if (req.method === 'POST') {
      let body;
      try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
      catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
      const { id, name, note, models, keysByProvider, setActive } = body;
      if (!name || !String(name).trim()) return json(res, 400, { error: '路由组名称必填' });
      if (!Array.isArray(models)) return json(res, 400, { error: 'models 必须是数组' });
      // 校验组内模型 ID 可解析（qualifiedId 或裸 ID），防止存进无法命中的配置
      const unknown = models.filter((s) => !modelIndex.byQualified.get(s) && !modelIndex.byPlain.get(s));
      if (unknown.length) return json(res, 400, { error: '以下模型 ID 无法识别: ' + unknown.join(', ') });
      const cleanKeys = {};
      for (const [prov, keys] of Object.entries(keysByProvider || {})) {
        const arr = (Array.isArray(keys) ? keys : []).map((k) => String(k).trim()).filter(Boolean);
        if (arr.length) cleanKeys[prov] = arr;
      }
      const gid = id || 'rg-' + crypto.randomBytes(4).toString('hex');
      const prev = cfg.routeGroups.find((g) => g.id === gid);
      const entry = { id: gid, name: String(name).trim(), note: String(note || ''), models: [...models], keysByProvider: Object.keys(cleanKeys).length ? cleanKeys : undefined };
      entry.smart = !!body.smart; // 智能路由：组内按任务难度分档调用
      // 启用状态：显式 setActive 优先；否则新建=未启用、编辑=保持原状态
      entry.active = setActive === true ? true : setActive === false ? false : !!prev?.active;
      if (prev) {
        // 传入的 key 为空串数组表示"保持原值"（脱敏回显后保存），只有显式 null 才清除
        if (keysByProvider === undefined && prev.keysByProvider) {
          entry.keysByProvider = prev.keysByProvider;
        }
        cfg.routeGroups.splice(cfg.routeGroups.indexOf(prev), 1, entry);
      } else {
        cfg.routeGroups.push(entry);
      }
      // 单选启用：某组启用时其他组全部停用
      if (entry.active) cfg.routeGroups.forEach((g) => { if (g.id !== gid) g.active = false; });
      cfg.gateway.activeRouteGroup = entry.active ? gid : null;
      persistConfig();
      log(`⚙ 路由组已保存: ${entry.name}（${entry.models.length} 个模型${entry.keysByProvider ? '，含 Key 池覆盖' : ''}${entry.active ? '，已启用' : ''}）`);
      return json(res, 200, { ok: true, id: gid });
    }
    if (req.method === 'DELETE') {
      const gid = new URL(req.url, 'http://x').searchParams.get('id');
      const before = cfg.routeGroups.length;
      cfg.routeGroups = cfg.routeGroups.filter((g) => g.id !== gid);
      if (cfg.routeGroups.length === before) return json(res, 404, { error: '路由组不存在' });
      if (cfg.gateway.activeRouteGroup === gid) cfg.gateway.activeRouteGroup = null;
      persistConfig();
      log(`⚙ 路由组已删除: ${gid}`);
      return json(res, 200, { ok: true });
    }
  }

  // ---- 路由组启用切换：{ id: 'rg-xxx' } 启用该组，{ id: null } 回默认任务链路 ----
  if (req.method === 'POST' && pathname === '/admin/api/route-groups/activate') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    cfg.routeGroups = cfg.routeGroups || [];
    const id = body.id ? String(body.id) : null;
    if (id !== null) {
      const g = cfg.routeGroups.find((x) => x.id === id || x.name === id);
      if (!g) return json(res, 404, { error: '路由组不存在' });
      cfg.routeGroups.forEach((x) => { x.active = x.id === g.id; });
      cfg.gateway.activeRouteGroup = g.id;
      log(`⚙ 生效路由切换: 路由组「${g.name}」（${g.models.length} 个模型）`);
    } else {
      cfg.routeGroups.forEach((x) => { x.active = false; });
      cfg.gateway.activeRouteGroup = null;
      log('⚙ 生效路由切换: 默认（任务路由链路）');
    }
    persistConfig();
    return json(res, 200, { ok: true, active: cfg.gateway.activeRouteGroup });
  }

  // ---- 管理员 Token 设置（改密 / 重置） ----
  // 安全约束：改密是高危操作，要求 CSRF 校验（跨站请求不能改密码）、
  // 拒绝弱凭据（否则下次启动会被自动替换，反而丢失用户设置的密码）、
  // 成功后撤销全部旧会话并给调用方发新会话（否则改完自己被踢出）。
  if (req.method === 'POST' && pathname === '/admin/api/admin-token/rotate') {
    requireAdminMutation(req); // CSRF：无 x-admin-token 头时校验 Origin/Referer
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }

    const nextToken = String(body.newAdminToken || '').trim();
    if (nextToken.length < 16 || nextToken.length > 512) {
      return json(res, 400, { error: '新管理 Token 长度必须为 16-512 个字符' });
    }
    if (safeEqual(nextToken, cfg.gateway.adminToken)) {
      return json(res, 400, { error: '新管理 Token 不能与当前值相同' });
    }
    // 弱凭据一律拒绝：这些值下次启动会被自动替换，导致用户设置的密码"失效"
    const weak = findWeakCredentials({ gateway: { adminToken: nextToken } });
    if (weak.length) {
      return json(res, 400, {
        error: '该 Token 强度不足，将无法长期生效',
        reasons: weak.map((w) => w.path),
        hint: '要求：≥16 位、字符种类 ≥5、不得以 admin/password/token 等开头、不得使用常见弱口令',
      });
    }

    cfg.gateway.adminToken = nextToken;
    persistConfig();
    adminSessions.revokeAll(); // 旧 Token 签发的会话全部失效
    // 给当前调用方发新会话，避免改完自己被踢出登录
    const hadCookie = !!parseAdminSessionCookie(req.headers.cookie || '');
    if (hadCookie) {
      const session = adminSessions.create(adminTokenFingerprint(cfg.gateway.adminToken));
      res.setHeader('Set-Cookie', serializeAdminSessionCookie(session.cookieValue, { socket: req.socket }));
    }
    log('🔑 管理员 Token 已更新，旧会话全部撤销');
    notify.send('admin_token_rotated', '🔑 管理员 Token 已更新', '所有旧会话已失效，其他设备需重新登录', { key: 'admin_token_rotated' });
    return json(res, 200, { ok: true, sessionsRevoked: true, reauthenticated: hadCookie });
  }

  // ---- 查询当前 Token 的强度体检（不返回明文） ----
  if (req.method === 'GET' && pathname === '/admin/api/admin-token/status') {
    const current = cfg.gateway.adminToken || '';
    const weak = findWeakCredentials({ gateway: { adminToken: current } });
    return json(res, 200, {
      length: current.length,
      fingerprint: adminTokenFingerprint(current), // 仅指纹，不泄露明文
      strong: weak.length === 0,
      issues: weak.map((w) => w.path),
      envPinned: !!process.env.MODEL_GATEWAY_ADMIN_TOKEN, // 被环境变量接管时改 config 不会生效
    });
  }

  // ---- 用户账户池管理（仅管理员角色） ----
  if (req.method === 'GET' && pathname === '/admin/api/users') {
    return json(res, 200, { users: userStore.list() });
  }
  if (req.method === 'POST' && pathname === '/admin/api/users') {
    requireAdminRole(req);
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    const r = userStore.create(body);
    if (r.error) return json(res, 400, { error: r.error });
    log(`👤 用户已创建：${r.user.username}（${r.user.role}）`);
    return json(res, 200, { ok: true, user: r.user });
  }
  if (req.method === 'POST' && pathname === '/admin/api/users/update') {
    requireAdminRole(req);
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    const r = userStore.update(body.id, body.patch || {});
    if (r.error) return json(res, 400, { error: r.error });
    // 禁用或解锁后立即撤销该用户的会话（禁用 = 断访问）
    if (body.patch && (body.patch.enabled === false || body.patch.unlock === true || body.patch.password)) {
      const why = body.patch.enabled === false ? '账户已被管理员禁用'
        : body.patch.unlock === true ? '账户已解锁，请重新登录'
        : '账户信息已更新';
      markSessionRevoked(body.id, why);
      adminSessions.revokeByUserId(body.id);
    }
    log(`👤 用户已更新：${r.user.username}`);
    return json(res, 200, { ok: true, user: r.user });
  }
  if (req.method === 'POST' && pathname === '/admin/api/users/reset-password') {
    requireAdminRole(req);
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    const r = userStore.changePassword(body.id, body.password, { requireCurrent: null });
    if (r.error) return json(res, 400, { error: r.error });
    markSessionRevoked(body.id, '管理员重置了密码，所有旧会话已失效');
    adminSessions.revokeByUserId(body.id); // 改密后旧会话立即失效
    const revokeAndForce = (Array.isArray(cfg.users) ? cfg.users : []).find((u) => u.id === body.id);
    if (revokeAndForce) {
      const updated = userStore.update(body.id, { mustChangePassword: body.forceChange === true });
      if (!updated.error) {
        adminSessions.revokeByUserId(body.id);
        log(`👤 管理员重置了用户密码：${updated.user.username}${updated.user.mustChangePassword ? '（要求首次登录后修改）' : ''}`);
        return json(res, 200, { ok: true, user: updated.user });
      }
    }
    return json(res, 200, { ok: true, user: r.user });
  }
  if (req.method === 'POST' && pathname === '/admin/api/users/delete') {
    requireAdminRole(req);
    let body;
    try { body = await readJsonBody(req, 64 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    const r = userStore.remove(body.id);
    if (r.error) return json(res, 404, { error: r.error });
    markSessionRevoked(body.id, '账户已被管理员删除');
    adminSessions.revokeByUserId(body.id);
    log(`👤 用户已删除：${body.id}`);
    return json(res, 200, { ok: true });
  }

  // ---- 当前登录主体（前端据此决定显示哪些入口） ----
  if (req.method === 'GET' && pathname === '/admin/api/me') {
    const auth = authenticateAdmin(req);
    if (!auth.ok) return json(res, 401, { error: '需要登录' });
    return json(res, 200, {
      principal: auth.principal,
      role: auth.role,
      via: auth.via,
      username: auth.user ? auth.user.username : null,
      isAdmin: auth.role === 'admin',
      canManageUsers: auth.role === 'admin',
      remoteConsoleEnabled: !!cfg.gateway.remoteConsoleEnabled,
    });
  }

  // ---- 设置保存（PATCH 仅更新提交字段；POST 保留兼容） ----
  if ((req.method === 'PATCH' || req.method === 'POST') && pathname === '/admin/api/settings') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    if (body.regenerateApiKey) cfg.gateway.apiKey = generateApiKey();
    for (const k of ['requestTimeoutMs', 'strategy', 'weightedPool', 'autoBanThreshold', 'autoBanMinutes', 'allowRemoteAdmin', 'streamIdleTimeoutMs', 'webhookUrl', 'replay', 'cache', 'modelSyncHours', 'priceSyncHours', 'autoSyncOnMiss', 'userMaxFailures', 'userLockMinutes']) {
      if (body[k] !== undefined) cfg.gateway[k] = body[k];
    }
    // 网络层防护
    for (const k of ['ipAllowlist', 'trustedProxies', 'rateLimit', 'tls']) {
      if (body[k] !== undefined) cfg.gateway[k] = body[k];
    }
    // TLS 变更需重建 server（证书变化后立即生效）
    if (body.tls !== undefined) {
      const nextTls = loadTlsOptions();
      if (nextTls && !tlsOptions) {
        log('⚠ TLS 已启用但当前进程仍以 HTTP 提供服务，重启网关后生效');
      } else if (!nextTls && tlsOptions) {
        log('⚠ TLS 配置无效，已回退 HTTP，重启网关后生效');
      }
    }
    notify.configure(cfg.gateway.webhookUrl || '', log);
    if (body.adminToken && body.adminToken.trim()) {
      if (String(body.adminToken).trim().length < 16) return json(res, 400, { error: '管理 Token 至少 16 个字符' });
      cfg.gateway.adminToken = body.adminToken.trim();
    }
    if (body.aliases && typeof body.aliases === 'object') cfg.aliases = body.aliases;
    persistConfig();
    scheduleSyncs(); // 同步间隔可能变了，重排定时器
    log('⚙ 网关设置已保存');
    return json(res, 200, { ok: true, apiKey: body.regenerateApiKey ? cfg.gateway.apiKey : undefined });
  }

  // ---- 别名管理 ----
  // ---- 模型库（ZCode 手动配置用：全供应商模型 + 裸 ID 归属标注） ----
  if (req.method === 'GET' && pathname === '/admin/api/catalog') {
    // 读取后台维护的全量快照，不在请求路径上等外部网络；投影逻辑在 lib/server/catalog.js
    // 投影对 2600+ 模型约 280ms，用短 TTL 缓存避免每次打开模型页都重算。
    const now = Date.now();
    if (!catalogProjectionCache.data || now - catalogProjectionCache.at >= CATALOG_CACHE_TTL_MS) {
      catalogProjectionCache.data = buildCatalog(cfg, getLaunchSnapshot('full'), { isFreeModel, modelTierSmart });
      catalogProjectionCache.at = now;
    }
    return json(res, 200, catalogProjectionCache.data);
  }

  // ---- 活动中心：促销聚合 + 人工活动管理 ----
  if (req.method === 'GET' && pathname === '/admin/api/promotions') {
    const now = Date.now();
    if (!promotionsProjectionCache.data || now - promotionsProjectionCache.at >= PROMOTIONS_CACHE_TTL_MS) {
      promotionsProjectionCache.data = buildPromotions(cfg, getLaunchSnapshot('full'), { now: () => now });
      promotionsProjectionCache.at = now;
    }
    return json(res, 200, promotionsProjectionCache.data);
  }
  if (req.method === 'POST' && pathname === '/admin/api/promotions') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    const promo = normalizeManualPromotion(body.promotion || body);
    const errors = validateManualPromotion(promo);
    if (errors.length) return json(res, 400, { error: errors.join('；') });
    if (!promo.id) promo.id = 'promo-' + crypto.randomBytes(4).toString('hex');
    if ((cfg.promotions || []).some((p) => p.id === promo.id)) return json(res, 400, { error: `活动 ID 已存在: ${promo.id}` });
    cfg.promotions = [...(cfg.promotions || []), promo];
    persistConfig();
    log(`🎯 人工活动已保存: ${promo.title}`);
    return json(res, 200, { ok: true, id: promo.id });
  }
  if (req.method === 'POST' && pathname.startsWith('/admin/api/promotions/delete/')) {
    const id = decodeURIComponent(pathname.split('/').pop());
    const before = (cfg.promotions || []).length;
    cfg.promotions = (cfg.promotions || []).filter((p) => p.id !== id);
    if (cfg.promotions.length === before) return json(res, 404, { error: '未找到活动' });
    persistConfig();
    log(`🎯 人工活动已删除: ${id}`);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && pathname.startsWith('/admin/api/promotions/toggle/')) {
    const id = decodeURIComponent(pathname.split('/').pop());
    const promo = (cfg.promotions || []).find((p) => p.id === id);
    if (!promo) return json(res, 404, { error: '未找到活动' });
    promo.enabled = promo.enabled === false;
    promo.updatedAt = new Date().toISOString();
    persistConfig();
    log(`🎯 人工活动 ${id} 已${promo.enabled ? '启用' : '禁用'}`);
    return json(res, 200, { ok: true, enabled: promo.enabled });
  }

  // ---- 模型价格手动同步 ----
  if (req.method === 'POST' && pathname === '/admin/api/sync-prices') {
    const r = await runPriceSync('manual');
    return json(res, r.ok ? 200 : 502, r);
  }

  if (req.method === 'GET' && pathname === '/admin/api/aliases') {
    return json(res, 200, { aliases: cfg.aliases || {} });
  }
  if (req.method === 'POST' && pathname === '/admin/api/aliases') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    if (!body.aliases || typeof body.aliases !== 'object') return json(res, 400, { error: 'aliases 必须是对象' });
    cfg.aliases = body.aliases;
    persistConfig();
    log('⚙ 模型别名已保存');
    return json(res, 200, { ok: true });
  }

  // ---- 配置导出/导入（默认脱敏，原始导出需显式确认） ----
  if (req.method === 'GET' && pathname === '/admin/api/config') {
    const includeSecrets = new URL(req.url, 'http://x').searchParams.get('includeSecrets') === 'true';
    // 安全：明文导出是"读取即泄密"，属管理员专属。角色闸门只拦写方法，
    // 这里显式追加校验，否则只读用户加个查询参数就能导出全部渠道密钥。
    if (includeSecrets && authenticateAdmin(req).role !== 'admin') {
      return json(res, 403, { error: '导出含明文凭据仅限管理员' });
    }
    const exported = structuredClone(cfg);
    if (!includeSecrets) {
      exported.gateway.apiKey = maskKey(exported.gateway.apiKey);
      exported.gateway.adminToken = maskKey(exported.gateway.adminToken);
      for (const provider of exported.providers || []) {
        provider.apiKey = provider.apiKey ? maskKey(provider.apiKey) : provider.apiKey;
        provider.keys = (provider.keys || []).map(maskKey);
        if (provider.oauth) {
          provider.oauth.accessToken = provider.oauth.accessToken ? '[REDACTED]' : provider.oauth.accessToken;
          provider.oauth.refreshToken = provider.oauth.refreshToken ? '[REDACTED]' : provider.oauth.refreshToken;
        }
      }
      for (const token of exported.tokens || []) token.key = maskKey(token.key);
    }
    return json(res, 200, { ...exported, _export: { includeSecrets, redacted: !includeSecrets } });
  }
  if (req.method === 'POST' && pathname === '/admin/api/config/import') {
    let body;
    try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024); }
    catch (_) { return json(res, 400, { error: 'JSON 解析失败' }); }
    if (!Array.isArray(body.providers)) return json(res, 400, { error: '导入文件缺少 providers 数组' });
    if (body._export?.redacted) {
      delete body._export;
      if (String(body.gateway?.apiKey || '').includes('****')) delete body.gateway.apiKey;
      if (String(body.gateway?.adminToken || '').includes('****')) delete body.gateway.adminToken;
      for (const incoming of body.providers) {
        if (String(incoming.apiKey || '').includes('****')) delete incoming.apiKey;
        if (Array.isArray(incoming.keys) && incoming.keys.every((key) => String(key).includes('****'))) delete incoming.keys;
        if (incoming.oauth) {
          if (incoming.oauth.accessToken === '[REDACTED]') delete incoming.oauth.accessToken;
          if (incoming.oauth.refreshToken === '[REDACTED]') delete incoming.oauth.refreshToken;
        }
      }
      for (const token of body.tokens || []) if (String(token.key || '').includes('****')) delete token.key;
    }
    cfg = mergeConfigSave(cfg, body);
    persistConfig();
    modelIndex = buildModelIndex(cfg);
    log('⚙ 配置已导入');
    return json(res, 200, { ok: true });
  }

  // ---- 模型同步：从各上游拉取真实模型列表并合并进配置 ----
  if (req.method === 'POST' && pathname === '/admin/api/sync-models') {
    let body = {};
try { body = await readJsonBody(req, cfg.gateway.maxRequestBytes || 20 * 1024 * 1024, { allowEmpty: true }); } catch (_) {}
const r = await runModelSync(body.provider || null, 'manual', { prune: body.prune === true });
    return json(res, 200, { ok: true, ...r });
  }

  // ---- 一键全量同步（模型库「同步模型」按钮）：全渠道模型刷新 → 价格/上下文/发布日期补足 ----
  if (req.method === 'POST' && pathname === '/admin/api/sync-all') {
    const models = await runModelSync(null, 'manual');
    const prices = await runPriceSync('manual');
    return json(res, 200, {
      ok: !!(models && prices && !models.error && prices.ok !== false),
      models: { added: models.totalAdded ?? 0, removed: models.totalRemoved ?? 0, okProviders: (models.results || []).filter((r) => r.ok).length, total: (models.results || []).length },
      prices: { updated: prices.updated ?? 0, priced: prices.priced ?? 0, ctxFilled: prices.ctxFilled ?? 0, dated: prices.dated ?? 0 },
    });
  }

  // ---- 清空统计数据（用量/日志/令牌用量，不动配置） ----
  if (req.method === 'POST' && pathname === '/admin/api/stats/reset') {
    quota.resetAllStats();
    log('⚙ 统计数据已清空');
    return json(res, 200, { ok: true });
  }

  // ---- 官方额度查询 ----
  if (req.method === 'GET' && pathname === '/admin/api/quota') {
    const cached = {};
    for (const p of cfg.providers) {
      const q = quota.getOfficialQuota(p.name);
      cached[p.name] = q ? { ...q.result, ageMs: Date.now() - q.ts } : null;
    }
    return json(res, 200, { quotas: cached });
  }
  if (req.method === 'POST' && pathname.startsWith('/admin/api/quota/refresh')) {
    const name = pathname.split('/').pop();
    if (name && name !== 'refresh' && !pathname.endsWith('/refresh')) {
      const r = await refreshOfficialQuota(decodeURIComponent(name));
      return json(res, 200, { ok: true, provider: name, result: r });
    }
    const results = await refreshAllQuotas();
    return json(res, 200, { ok: true, results });
  }

  // ---- 计量与健康观测：缓存/估算占比、流式保真、模型漂移、OTel 状态 ----
  if (req.method === 'GET' && pathname === '/admin/api/observability') {
    const h = quota.getSummary().history || [];
    const recent = h.slice(-500);
    const counted = (pred) => recent.filter(pred).length;
    const streams = recent.filter((r) => r.stream);
    const ttfbVals = streams.map((r) => r.ttfbMs).filter((v) => typeof v === 'number').sort((a, b) => a - b);
    const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : null);
    const cacheRead = recent.reduce((s, r) => s + (r.cachedRead || 0), 0);
    const cacheWrite = recent.reduce((s, r) => s + (r.cacheWrite || 0), 0);
    const denom = cacheRead + cacheWrite;
    return json(res, 200, {
      // 估算 vs 真实：不把估算藏起来（Bifrost/Higress 直接计零，我们选择标注）
      usage: {
        total: recent.length,
        estimated: counted((r) => r.usageSource === 'estimated'),
        provider: counted((r) => r.usageSource === 'provider'),
        estimatedPct: recent.length ? Math.round(counted((r) => r.usageSource === 'estimated') / recent.length * 100) : 0,
      },
      // 缓存：命中率决定盈亏（低于 break-even 开缓存反而更贵）
      cache: {
        cachedRead: cacheRead, cacheWrite: cacheWrite,
        hitRate: denom ? Math.round((cacheRead / denom) * 100) : 0,
        breakEvenHint: '5 分钟缓存盈亏平衡命中率约 21.7%，1 小时约 52.6%（相对缓存写费率）',
      },
      // 流式保真
      streaming: {
        total: streams.length,
        completed: streams.filter((r) => r.sawDone).length,
        truncated: streams.filter((r) => r.truncatedReason).length,
        truncatedReasons: streams.reduce((acc, r) => {
          if (r.truncatedReason) acc[r.truncatedReason] = (acc[r.truncatedReason] || 0) + 1;
          return acc;
        }, {}),
        ttfbP50: pct(ttfbVals, 0.5), ttfbP95: pct(ttfbVals, 0.95),
        avgChunks: streams.length ? Math.round(streams.reduce((s, r) => s + (r.chunkCount || 0), 0) / streams.length) : 0,
      },
      // 重试与降级决策记录
      retries: {
        withRetry: counted((r) => Array.isArray(r.attempts) && r.attempts.length),
        avgWaitsMs: (() => {
          const w = recent.flatMap((r) => (r.attempts || []).map((a) => a.waitedMs)).filter(Number.isFinite);
          return w.length ? Math.round(w.reduce((a, b) => a + b, 0) / w.length) : 0;
        })(),
        retryAfterHonored: recent.flatMap((r) => (r.attempts || [])).filter((a) => a.source === 'retry-after').length,
      },
      drift: driftEvents.slice(0, 20),
      otel: otel.stats(),
    });
  }

  return json(res, 404, { error: '未知管理接口' });
}

// 完整历史（绕过 getSummary 的 50 条截断，走 quota store 统一出口）
function fullHistory() {
  return quota.getHistory();
}

// 看板磁盘状态由调用方读取；聚合与令牌投影保持在纯模块中。

// ---------------- 网络层防护 ----------------
// 远程开放时，纯账号口令不足以守住入口：HTTP 明文可被嗅探、攻击者可轮番爆破账号。
// 这里在与账号体系正交的层面做准入控制：IP 白名单 → 传输加密 → 登录限流。
const netGuard = require('./lib/net-guard');

// HTTPS：配置了证书就用 TLS，避免 Token/口令在网络上明文传输
function loadTlsOptions() {
  const t = cfg.gateway.tls || {};
  if (!t.enabled) return null;
  try {
    const key = t.keyFile || t.key;
    const cert = t.certFile || t.cert;
    if (!key || !cert) {
      log('⚠ TLS 已启用但缺少证书配置，回退到 HTTP（凭据将明文传输）');
      return null;
    }
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  } catch (e) {
    log(`⚠ TLS 证书读取失败，回退到 HTTP: ${e.message}`);
    return null;
  }
}
let tlsOptions = loadTlsOptions();
const serverFactory = tlsOptions ? https : http;

function requestIp(req) {
  return netGuard.clientAddress(req, (cfg.gateway.trustedProxies) || []).ip;
}

// 全局准入：限流 + IP 白名单 + 明文远程告警
function guardRequest(req, res, pathname) {
  const ip = requestIp(req);
  const g = cfg.gateway;

  // 1) 全局限流：单 IP 请求速率，防暴力刷接口
  if (g.rateLimit && g.rateLimit.enabled !== false) {
    const window = (g.rateLimit.windowSeconds || 60) * 1000;
    const max = g.rateLimit.maxPerWindow || 600;
    const now = Date.now();
    const bucket = (globalRateBuckets.get(ip) || []).filter((ts) => ts > now - window);
    if (bucket.length >= max) {
      const retryAfter = Math.max(1, Math.ceil((bucket[0] + window - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      globalRateBuckets.set(ip, bucket);
      return { blocked: true, status: 429, body: { error: { message: `请求过于频繁，请 ${retryAfter} 秒后重试` } } };
    }
    bucket.push(now);
    globalRateBuckets.set(ip, bucket);
    // 定期清理，避免 Map 无限增长
    if (globalRateBuckets.size > 5000) {
      for (const [k, v] of globalRateBuckets) {
        if (!v.some((ts) => ts > now - window)) globalRateBuckets.delete(k);
      }
    }
  }

  // 2) IP 白名单（仅对远程生效；本机始终放行，避免把自己锁在门外）
  const isLoop = netGuard.isLoopback(ip);
  if (!isLoop) {
    const allow = netGuard.isAddressAllowed(ip, g.ipAllowlist || []);
    if (!allow.allowed) {
      return { blocked: true, status: 403, body: { error: { message: '来源 IP 不在允许列表内' } } };
    }
    // 3) 远程 + 无 TLS：凭据明文过网，主动告警（不阻断，但必须让人知道）
    if (!tlsOptions && g.warnOnPlainRemote !== false) {
      notify.send('plain_remote', '⚠ 远程访问未启用 HTTPS', `来源 ${ip} 正以明文 HTTP 访问，Token 与口令可被嗅探。请配置 gateway.tls 或置于反向代理之后`, { key: 'plain_remote' });
    }
  }
  return { blocked: false, ip, isLoop };
}
const globalRateBuckets = new Map();
const openSockets = new Set();

const server = serverFactory.createServer(tlsOptions || {}, async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const guard = guardRequest(req, res, pathname);
  if (guard.blocked) {
    return json(res, guard.status, guard.body);
  }
  const requestKind = pathname.startsWith('/admin') ? 'admin' : pathname.includes('chat') ? 'chat' : pathname.includes('messages') ? 'messages' : pathname.includes('embeddings') ? 'embeddings' : pathname.includes('models') ? 'models' : 'other';
  const runtimeId = runtimeTracker.start({ kind: requestKind, phase: 'received' });
  let runtimeFinished = false;
  const finishRuntime = (ok, aborted = false) => {
    if (runtimeFinished) return;
    runtimeFinished = true;
    if (aborted) runtimeTracker.abort(runtimeId, { ok });
    else runtimeTracker.finish(runtimeId, { ok });
  };
  res.once('finish', () => finishRuntime(res.statusCode < 400));
  res.once('close', () => { if (!res.writableFinished) finishRuntime(false, true); });

  try {
    if (pathname === '/' && req.method === 'GET') {
      res.writeHead(302, { Location: '/admin' });
      return res.end();
    }
    if (pathname.startsWith('/admin')) return await handleAdmin(req, res, pathname);

    if (pathname === '/health/live') {
      return json(res, 200, { ok: true, uptimeSec: Math.floor(process.uptime()) });
    }
    if (pathname === '/health/ready') {
      const report = readinessReport();
      return json(res, report.ready ? 200 : 503, { ok: report.ready, draining: shuttingDown, reasons: report.reasons });
    }
    if (pathname === '/health') {
      return json(res, shuttingDown ? 503 : 200, { ok: !shuttingDown });
    }

    // 以下为 /v1/*：主密钥或已发放令牌均可（Anthropic 客户端用 x-api-key，OpenAI 客户端用 Bearer）
    const auth = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '') || String(req.headers['x-api-key'] || '');
    const a = tokensLib.authenticate(cfg, auth);
    if (!a.ok) return json(res, a.status || 401, { error: { message: a.error, type: 'gateway_auth_error' } });
    const token = a.token || null;
    const master = !!a.master;

    if (pathname === '/v1/models' && req.method === 'GET') return handleModels(req, res);
    if (pathname === '/v1/chat/completions' && req.method === 'POST') return await handleChat(req, res, token, master);
    if (pathname === '/v1/messages' && req.method === 'POST') return await handleAnthropicMessages(req, res, token, master);
    if (pathname === '/v1/embeddings' && req.method === 'POST') return await handleEmbeddings(req, res, token, master);

    return json(res, 404, { error: { message: `未知路径 ${pathname}（支持 /v1/models、/v1/chat/completions、/v1/messages、/v1/embeddings）` } });
  } catch (e) {
    // 尊重调用方设置的状态码（鉴权 401/403、限流 429 等），其余才归为 500
    const status = Number.isInteger(e.statusCode) && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
    if (status >= 500) log(`✗ 服务异常: ${e.message}`);
    else log(`⚠ 请求被拒（${status}）: ${e.message}`);
    if (!res.headersSent) json(res, status, { error: { message: e.message } });
  }
});

server.on('connection', (socket) => {
  openSockets.add(socket);
  socket.once('close', () => openSockets.delete(socket));
});

server.listen(cfg.gateway.port, cfg.gateway.host || '127.0.0.1', () => {
  const enabled = cfg.providers.filter((p) => p.enabled);
  const totalModels = enabled.reduce((n, p) => n + (p.models || []).length, 0);
  const freeModels = enabled.reduce((n, p) => n + (p.models || []).filter((m) => isFreeModel(m)).length, 0);
  console.log('==============================================');
  console.log('  model-gateway 已启动');
  console.log(`  统一入口   http://localhost:${cfg.gateway.port}/v1`);
  console.log(`  管理界面   http://localhost:${cfg.gateway.port}/admin`);
  console.log(`  供应商     ${enabled.length} 家已启用（${enabled.map((p) => p.name).join(', ')}）`);
  console.log(`  模型总数   ${totalModels}（免费 ${freeModels}）`);
  console.log(`  令牌数     ${cfg.tokens.length}（主密钥始终可用）`);
  console.log(`  路由策略   ${cfg.gateway.strategy}`);
  // 网络层防护状态：远程开放时最需要一眼看清
  const remoteOpen = !!cfg.gateway.remoteConsoleEnabled;
  const allowCount = (cfg.gateway.ipAllowlist || []).length;
  console.log('----------------------------------------------');
  console.log(`  网络防护   ${tlsOptions ? 'HTTPS 已启用' : 'HTTP（凭据明文传输）'}`);
  console.log(`  远程工作台 ${remoteOpen ? '已开启' : '未开启（仅本机）'}`);
  console.log(`  IP 白名单  ${allowCount ? `${allowCount} 条规则` : '未设置（不限制来源）'}`);
  console.log(`  全局限流   ${cfg.gateway.rateLimit?.enabled === false ? '已关闭' : `${cfg.gateway.rateLimit?.maxPerWindow || 600} 次 / ${cfg.gateway.rateLimit?.windowSeconds || 60} 秒 / IP`}`);
  if (remoteOpen && !tlsOptions && allowCount === 0) {
    console.warn('  [安全] 远程已开放但既无 TLS 也无 IP 白名单：凭据可被嗅探且来源不受限，建议至少配置其一。');
  }
  console.log('==============================================');
  console.log('  ZCode 接入：设置 → 供应商 → 添加 OpenAI 兼容');
  console.log(`    baseURL: http://localhost:${cfg.gateway.port}/v1`);
  console.log(`    apiKey : ${maskKey(cfg.gateway.apiKey)}（完整值请从安全凭据存储获取）`);
  console.log('==============================================');
});

// ---------------- 启动时与每 10 分钟后台探测官方额度 ----------------
if (process.env.MODEL_GATEWAY_DISABLE_EXTERNAL !== '1') {
  (async () => {
    try { await refreshAllQuotas(); } catch (_) {}
  })();
  setInterval(() => { refreshAllQuotas().catch(() => {}); }, 10 * 60000).unref();
}

// ---------------- 配置热重载（外部修改后保留上一份有效配置） ----------------
lastConfigHash = crypto.createHash('sha256').update(fs.readFileSync(CONFIG_PATH)).digest('hex');
let reloadTimer = null;
let configWatcher = null;
function reloadConfigIfChanged() {
  try {
    const currentHash = crypto.createHash('sha256').update(fs.readFileSync(CONFIG_PATH)).digest('hex');
    if (currentHash === lastConfigHash) return;
    lastConfigHash = currentHash;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      try {
        const next = loadConfig();
        cfg = next;
        modelIndex = buildModelIndex(cfg);
        invalidateConfigCache();
        notify.configure(cfg.gateway.webhookUrl || '', log);
        initOtel();
        scheduleSyncs();
        scheduleLaunchRefresh();
        adminSessions.revokeAll();
        log('⚙ 检测到 config.json 变更，已热重载并撤销旧管理会话');
      } catch (e2) { log('⚙ 配置热重载失败，继续使用上一份有效配置: ' + e2.message); }
    }, 100);
  } catch (e) {
    log('⚙ 配置热重载失败: ' + e.message);
  }
}
const configWatchEnabled = process.env.MODEL_GATEWAY_CONFIG_WATCH !== '0'
  && (process.env.MODEL_GATEWAY_CONFIG_WATCH === '1' || process.env.MODEL_GATEWAY_DISABLE_EXTERNAL !== '1');
if (configWatchEnabled) {
  fs.watchFile(CONFIG_PATH, { persistent: false, interval: 1000 }, reloadConfigIfChanged);
  configWatcher = { close: () => fs.unwatchFile(CONFIG_PATH, reloadConfigIfChanged) };
}

// ---- 模型/价格同步协调器（编排逻辑已抽出到 lib/server/sync-coordinator.js） ----
const syncCoordinator = createSyncCoordinator({
  getCfg: () => cfg,
  rebuildModelIndex: () => { modelIndex = buildModelIndex(cfg); },
  persistConfig: () => persistConfig(),
  syncHealth,
  quota, notify, log,
  fetchModels, planModelSync, makeReleaseMeta, syncPrices,
  isExternalDisabled: () => process.env.MODEL_GATEWAY_DISABLE_EXTERNAL === '1',
});
const { runModelSync, runPriceSync, scheduleSyncs, stopTimers: stopSyncTimers, auditRouteGroups, getRouteGroupAudit } = syncCoordinator;
scheduleSyncs();
scheduleLaunchRefresh();

// 平滑关闭：停止接受新连接并等待活跃请求，超时后强制收束。
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，停止新请求并等待活跃请求`);
  stopSyncTimers();
  clearInterval(launchRefreshTimer);
  clearTimeout(reloadTimer);
  if (configWatcher) configWatcher.close();
  const forceCloseTimer = setTimeout(() => {
    for (const socket of openSockets) socket.destroy();
  }, 3000);
  forceCloseTimer.unref?.();
  await new Promise((resolve) => server.close(resolve));
  clearTimeout(forceCloseTimer);
  try { quota.flushNow({ throwOnError: true }); } catch (e) { log(`⚠ quota flush 失败: ${e.message}`); }
  try { metrics.close({ flush: true }); } catch (e) { log(`⚠ metrics flush 失败: ${e.message}`); }
  process.exit(0);
}
process.on('message', (message) => {
  if (message?.type === 'shutdown') shutdown('IPC').catch((e) => { log(e.stack || e.message); process.exit(1); });
});
process.on('SIGINT', () => { shutdown('SIGINT').catch((e) => { log(e.stack || e.message); process.exit(1); }); });
process.on('SIGTERM', () => { shutdown('SIGTERM').catch((e) => { log(e.stack || e.message); process.exit(1); }); });
