'use strict';

// Builds one redacted, synchronous runtime view from request tracking and independent
// health sources. Sources may be plain data, snapshot objects, or ordinary sync functions.

const SOURCE_KEYS = Object.freeze([
  'cache',
  'replay',
  'capacity',
  'sync',
  'oauth',
  'persistence',
  'provider',
  'watchdog',
]);

const ALERT_TYPES = Object.freeze([
  'persist',
  'oauth',
  'capacity',
  'replay',
  'cache',
  'sync',
  'provider',
  'watchdog',
  'all-failed',
  'stuck',
]);

const MAX_DEPTH = 7;
const MAX_ARRAY_ITEMS = 100;
const MAX_OBJECT_KEYS = 200;
const MAX_STRING_LENGTH = 2000;
const SECRET_KEY_PATTERN = /^(?:authorization|proxy-authorization|www-authenticate|cookie|set-cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|private[-_]?key|password|passwd|secret|credential|credentials|token)$/i;
const SECRET_VALUE_PATTERNS = [
  /\bBearer\s+[^\s"',;]+/gi,
  /\b(?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret|authorization)\s*[:=]\s*[^\s&"',;]+/gi,
  /(?:^|[?&\s])(?:sk|oat|rk|xox[baprs])[-_][A-Za-z0-9._-]{6,}/gi,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
];
const FAILURE_STATUSES = new Set(['error', 'failed', 'failure', 'unhealthy', 'down', 'offline']);

function redactString(value) {
  let output = String(value);
  for (const pattern of SECRET_VALUE_PATTERNS) output = output.replace(pattern, (match) => {
    const separator = match.match(/^(Bearer\s+|(?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret|authorization)\s*[:=]\s*)/i)?.[0] || '';
    return `${separator}[REDACTED]`;
  });
  return output.length > MAX_STRING_LENGTH ? `${output.slice(0, MAX_STRING_LENGTH)}…[TRUNCATED]` : output;
}

function sanitizeSnapshot(value, options = {}) {
  const depth = options.depth || 0;
  const seen = options.seen || new WeakSet();

  if (value == null || typeof value === 'boolean') return value == null ? null : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return '[FUNCTION]';
  if (typeof value === 'symbol') return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Error) {
    return {
      name: redactString(value.name || 'Error'),
      ...(value.code == null ? {} : { code: redactString(value.code) }),
      message: redactString(value.message || ''),
    };
  }
  if (value instanceof Promise) return { status: 'error', error: 'async_provider_unsupported' };
  if (depth >= MAX_DEPTH) return '[TRUNCATED]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const output = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeSnapshot(item, { depth: depth + 1, seen }));
      if (value.length > MAX_ARRAY_ITEMS) output.push('[TRUNCATED]');
      return output;
    }
    if (value instanceof Map) {
      return sanitizeSnapshot(Object.fromEntries(value), { depth: depth + 1, seen });
    }
    if (value instanceof Set) {
      return sanitizeSnapshot([...value], { depth: depth + 1, seen });
    }
    if (typeof value === 'object') {
      const entries = Object.entries(value);
      const output = {};
      for (const [key, item] of entries.slice(0, MAX_OBJECT_KEYS)) {
        output[key] = SECRET_KEY_PATTERN.test(key) ? '[REDACTED]' : sanitizeSnapshot(item, { depth: depth + 1, seen });
      }
      if (entries.length > MAX_OBJECT_KEYS) output['[TRUNCATED]'] = true;
      return output;
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

function finiteTimestamp(value, fallback) {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

function ratio(value) {
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) return null;
  return result > 1 ? result / 100 : result;
}

function parseTime(value) {
  if (typeof value === 'number' || /^\d+$/.test(String(value || ''))) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric >= 1000000000 && numeric < 100000000000) return numeric * 1000;
    return numeric;
  }
  const result = Date.parse(String(value || ''));
  return Number.isFinite(result) ? result : null;
}

function walkObjects(value, output = [], seen = new WeakSet(), depth = 0) {
  if (!value || typeof value !== 'object' || depth > MAX_DEPTH || seen.has(value)) return output;
  seen.add(value);
  output.push(value);
  if (Array.isArray(value)) {
    for (const item of value) walkObjects(item, output, seen, depth + 1);
  } else {
    for (const item of Object.values(value)) walkObjects(item, output, seen, depth + 1);
  }
  return output;
}

function failedRecord(record) {
  const status = String(record.status || '').toLowerCase();
  return record.ok === false || record.healthy === false || FAILURE_STATUSES.has(status) || Boolean(record.error);
}

function addAlert(alerts, type, severity, message, details = {}) {
  alerts.push({ type, severity, message, details });
}

function evaluateAlerts(snapshot = {}, options = {}) {
  const alerts = [];
  const at = finiteTimestamp(options.now ?? snapshot.generatedAt, Date.now());
  const capacityWarning = ratio(options.capacityWarningRatio ?? 0.9);
  const replayWarning = ratio(options.replayWarningRatio ?? 0.9);
  const cacheWarning = ratio(options.cacheWarningRatio ?? 0.9);
  const cacheMinHitRate = ratio(options.cacheMinHitRate ?? 0.1);
  const oauthWarningMs = Number(options.oauthWarningMs ?? 5 * 60 * 1000);
  const syncStaleAfterMs = Number(options.syncStaleAfterMs ?? 24 * 60 * 60 * 1000);
  const stuckAfterMs = Number(options.stuckAfterMs ?? 2 * 60 * 1000);
  const persistenceStaleAfterMs = Number(options.persistenceStaleAfterMs ?? 5 * 60 * 1000);

  const persistence = snapshot.persistence;
  if (persistence && typeof persistence === 'object' && !Array.isArray(persistence)) {
    const ageMs = numberOrNull(persistence.ageMs);
    const stale = persistence.stale === true || persistence.status === 'stale' || (ageMs != null && ageMs >= persistenceStaleAfterMs);
    const failed = persistence.healthy === false || persistence.status === 'error' || persistence.status === 'failed';
    if (failed || stale) {
      addAlert(alerts, 'persist', failed ? 'critical' : 'warning', '持久化写入状态异常', {
        consecutiveFailures: numberOrNull(persistence.consecutiveFailures) || 0,
        stale: Boolean(stale),
      });
    }
  }

  const oauthObjects = walkObjects(snapshot.oauth);
  let oauthFailed = 0;
  let oauthExpired = 0;
  let oauthExpiring = 0;
  for (const item of oauthObjects) {
    if (failedRecord(item)) oauthFailed += 1;
    const status = String(item.status || '').toLowerCase();
    if (status === 'expired' || item.expired === true) oauthExpired += 1;
    const expiresAt = parseTime(item.expiresAt ?? item.expiry);
    if (expiresAt != null) {
      if (expiresAt <= at) oauthExpired += 1;
      else if (expiresAt - at <= oauthWarningMs) oauthExpiring += 1;
    }
  }
  if (oauthFailed || oauthExpired || oauthExpiring) {
    addAlert(alerts, 'oauth', oauthFailed || oauthExpired ? 'critical' : 'warning', 'OAuth 凭据状态需要处理', {
      failed: oauthFailed,
      expired: oauthExpired,
      expiring: oauthExpiring,
    });
  }

  const capacityObjects = walkObjects(snapshot.capacity);
  let capacityNear = 0;
  let capacityFull = 0;
  let capacityQueued = 0;
  let capacityRejected = 0;
  for (const item of capacityObjects) {
    const max = numberOrNull(item.max ?? item.limit ?? item.capacity);
    const active = numberOrNull(item.active);
    let utilization = ratio(item.utilization ?? item.usage);
    if (utilization == null && max != null && max > 0 && active != null) utilization = active / max;
    if (utilization != null && utilization >= 1) capacityFull += 1;
    else if (utilization != null && utilization >= capacityWarning) capacityNear += 1;
    capacityQueued += numberOrNull(item.queued) || 0;
    capacityRejected += numberOrNull(item.rejected) || 0;
  }
  if (capacityFull || capacityNear || capacityQueued || capacityRejected) {
    addAlert(alerts, 'capacity', capacityFull || capacityQueued ? 'critical' : 'warning', '网关容量接近或达到上限', {
      nearLimit: capacityNear,
      full: capacityFull,
      queued: capacityQueued,
      rejected: capacityRejected,
    });
  }

  if (snapshot.replay && typeof snapshot.replay === 'object' && snapshot.replay.enabled !== false) {
    const replayObjects = walkObjects(snapshot.replay);
    const replayFailed = replayObjects.filter(failedRecord).length;
    let replayNear = 0;
    for (const item of replayObjects) {
      const max = numberOrNull(item.maxBytes ?? item.maxEntries ?? item.max ?? item.limit);
      const used = numberOrNull(item.totalBytes ?? item.size ?? item.entries ?? item.used);
      let utilization = ratio(item.utilization);
      if (utilization == null && max != null && max > 0 && used != null) utilization = used / max;
      if (utilization != null && utilization >= replayWarning) replayNear += 1;
    }
    if (replayFailed || replayNear) {
      addAlert(alerts, 'replay', replayFailed ? 'warning' : 'warning', '回放存储状态需要处理', {
        failed: replayFailed,
        nearLimit: replayNear,
      });
    }
  }

  if (snapshot.cache && typeof snapshot.cache === 'object' && snapshot.cache.enabled !== false) {
    const cacheObjects = walkObjects(snapshot.cache);
    const cacheFailed = cacheObjects.filter(failedRecord).length;
    let cacheNear = 0;
    let lowHitRate = 0;
    for (const item of cacheObjects) {
      const max = numberOrNull(item.maxEntries ?? item.max ?? item.limit);
      const used = numberOrNull(item.size ?? item.entries ?? item.used);
      let utilization = ratio(item.utilization);
      if (utilization == null && max != null && max > 0 && used != null) utilization = used / max;
      if (utilization != null && utilization >= cacheWarning) cacheNear += 1;
      const hitRate = ratio(item.hitRate);
      const samples = numberOrNull(item.samples ?? item.requests) || ((numberOrNull(item.hits) || 0) + (numberOrNull(item.misses) || 0));
      if (hitRate != null && samples >= 10 && hitRate < cacheMinHitRate) lowHitRate += 1;
    }
    if (cacheFailed || cacheNear || lowHitRate) {
      addAlert(alerts, 'cache', 'warning', '缓存状态需要处理', {
        failed: cacheFailed,
        nearLimit: cacheNear,
        lowHitRate,
      });
    }
  }

  const syncObjects = walkObjects(snapshot.sync);
  let syncFailed = 0;
  let syncDegraded = 0;
  let syncStale = 0;
  for (const item of syncObjects) {
    const status = String(item.status || '').toLowerCase();
    if (status === 'error' || status === 'failed' || item.ok === false) syncFailed += 1;
    else if (status === 'degraded') syncDegraded += 1;
    const lastAttemptAt = parseTime(item.lastAttemptAt ?? item.attemptedAt);
    if (lastAttemptAt != null && at - lastAttemptAt > syncStaleAfterMs) syncStale += 1;
  }
  if (syncFailed || syncDegraded || syncStale) {
    addAlert(alerts, 'sync', syncFailed ? 'critical' : 'warning', '模型或价格同步状态异常', {
      failed: syncFailed,
      degraded: syncDegraded,
      stale: syncStale,
    });
  }

  const providerObjects = walkObjects(snapshot.provider);
  let providerFailed = 0;
  let providerBlocked = 0;
  let providerCooling = 0;
  let providerNoCredentials = 0;
  for (const item of providerObjects) {
    if (item.enabled === false) continue;
    if (failedRecord(item) || item.status === 'quota_error') providerFailed += 1;
    if (item.blocked === true) providerBlocked += 1;
    if (item.status === 'no_credentials' || item.hasCredentials === false) providerNoCredentials += 1;
    const cooldownUntil = parseTime(item.cooldownUntil);
    if (cooldownUntil != null && cooldownUntil > at) providerCooling += 1;
  }
  if (providerFailed || providerBlocked || providerCooling || providerNoCredentials) {
    addAlert(alerts, 'provider', providerFailed || providerBlocked ? 'critical' : 'warning', '供应商健康状态异常', {
      failed: providerFailed,
      blocked: providerBlocked,
      cooling: providerCooling,
      noCredentials: providerNoCredentials,
    });
  }

  // watchdog 崩溃循环：父进程在窗口内反复重启子进程，属于严重运行态问题
  const watchdog = snapshot.watchdog;
  if (watchdog && typeof watchdog === 'object' && !Array.isArray(watchdog)) {
    if (watchdog.crashLoop === true || (numberOrNull(watchdog.recentRestarts) || 0) >= 3) {
      addAlert(alerts, 'watchdog', 'critical', '网关子进程处于崩溃循环，watchdog 反复重启', {
        recentRestarts: numberOrNull(watchdog.recentRestarts) || 0,
        totalRestarts: numberOrNull(watchdog.totalRestarts) || 0,
      });
    }
  }

  const runtime = snapshot.runtime && typeof snapshot.runtime === 'object' ? snapshot.runtime : {};
  const counters = runtime.counters && typeof runtime.counters === 'object' ? runtime.counters : {};
  const finished = numberOrNull(counters.finished) || 0;
  const success = numberOrNull(counters.success) || 0;
  const failure = numberOrNull(counters.failure) || 0;
  const allFailed = runtime.allFailed === true || snapshot.allFailed === true || (finished > 0 && success === 0 && failure === finished);
  if (allFailed) addAlert(alerts, 'all-failed', 'critical', '已完成的请求全部失败', { finished });

  const oldestAge = numberOrNull(runtime.oldest?.ageMs ?? runtime.oldestAgeMs);
  if (runtime.stuck === true || snapshot.stuck === true || (oldestAge != null && oldestAge >= stuckAfterMs)) {
    addAlert(alerts, 'stuck', oldestAge != null && oldestAge >= stuckAfterMs * 2 ? 'critical' : 'warning', '存在长时间未结束的请求', {
      ageMs: oldestAge || 0,
    });
  }

  return alerts;
}

function resolveSource(source, context) {
  if (source == null) return null;
  let value;
  try {
    if (typeof source === 'function') value = source(context);
    else if (typeof source.snapshot === 'function') value = source.snapshot();
    else value = source;
  } catch (_) {
    return { status: 'error', error: 'provider_failed' };
  }
  if (value && typeof value.then === 'function') return { status: 'error', error: 'async_provider_unsupported' };
  return value == null ? null : sanitizeSnapshot(value);
}

class RuntimeSnapshot {
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.runtime = options.runtime || null;
    this.sources = { ...(options.sources || {}) };
    for (const name of SOURCE_KEYS) {
      if (this.sources[name] == null && options[name] != null) this.sources[name] = options[name];
    }
    this.alertOptions = { ...(options.alerts || {}) };
  }

  setSource(name, source) {
    if (!SOURCE_KEYS.includes(name)) throw new TypeError(`未知运行快照来源: ${name}`);
    this.sources[name] = source;
    return this;
  }

  snapshot(overrides = {}) {
    const options = typeof overrides === 'number' ? { at: overrides } : (overrides || {});
    const at = finiteTimestamp(options.at, this.now());
    const context = { at, generatedAt: at };
    const output = {
      generatedAt: at,
      runtime: resolveSource(this.runtime, context),
    };
    for (const name of SOURCE_KEYS) output[name] = resolveSource(this.sources[name], context);
    output.alerts = evaluateAlerts(output, { ...this.alertOptions, now: at });
    return output;
  }
}

function createRuntimeSnapshot(options = {}) {
  return new RuntimeSnapshot(options);
}

module.exports = {
  RuntimeSnapshot,
  createRuntimeSnapshot,
  resolveSource,
  sanitizeSnapshot,
  redactString,
  evaluateAlerts,
  SOURCE_KEYS,
  ALERT_TYPES,
};
