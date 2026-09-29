'use strict';

// 健康指标、趋势快照与 token 窗口统计。所有持久化都使用同目录临时文件 + fsync + rename。
const fs = require('fs');
const path = require('path');
const { atomicWriteJson: writeAtomicJson } = require('./atomic-file');
const { MINUTE_MS, assertIanaTimeZone, getDateKey, getEpochMinute, isValidDateKey, isValidInstant } = require('./time');

const WINDOW_MS = 30 * 60 * 1000;
const WINDOW_MAX = 200;
const EMA_ALPHA = 0.1;
const EMA_MIN_N = 10;
const PERSIST_PATH = process.env.MODEL_GATEWAY_METRICS_PATH
  ? path.resolve(process.env.MODEL_GATEWAY_METRICS_PATH)
  : path.join(__dirname, '..', 'metrics.json');
const TRENDS_MAX = 48;
const TOKEN_DAYS_MAX = 31;
const TOKEN_MINUTES_MAX = 2 * 60 * 60 * 1000;

function clone(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}

function createMetricsStore(filePath = PERSIST_PATH, options = {}) {
  if (filePath && typeof filePath === 'object') {
    options = filePath;
    filePath = options.filePath || PERSIST_PATH;
  }
  if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('指标路径必须是非空字符串');
  const resolvedPath = path.resolve(filePath);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const timeZone = options.timeZone || 'UTC';
  assertIanaTimeZone(timeZone);

  const samples = new Map();
  const ema = new Map();
  let trends = [];
  let tokenUsage = {};
  let dirty = false;
  let flushTimer = null;
  let trendTimer = null;
  let loaded = false;

  function clearTrendTimer() {
    if (trendTimer) clearInterval(trendTimer);
    trendTimer = null;
  }

  function loadPersisted() {
    clearTrendTimer();
    samples.clear();
    ema.clear();
    trends = [];
    tokenUsage = {};
    try {
      const raw = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
      if (raw.samples && typeof raw.samples === 'object' && !Array.isArray(raw.samples)) {
        for (const [qualifiedId, rows] of Object.entries(raw.samples)) {
          if (!Array.isArray(rows)) continue;
          const validRows = rows.filter((row) => row && isValidInstant(row.ts));
          if (validRows.length) samples.set(qualifiedId, validRows.slice(-WINDOW_MAX));
        }
      }
      if (raw.ema && typeof raw.ema === 'object' && !Array.isArray(raw.ema)) {
        for (const [qualifiedId, value] of Object.entries(raw.ema)) {
          if (value && typeof value.success === 'number' && typeof value.n === 'number') ema.set(qualifiedId, value);
        }
      }
      if (Array.isArray(raw.trends)) trends = raw.trends.filter((entry) => entry && isValidInstant(entry.ts)).slice(-TRENDS_MAX);
      if (raw.tokenUsage && typeof raw.tokenUsage === 'object' && !Array.isArray(raw.tokenUsage)) {
        for (const [day, rows] of Object.entries(raw.tokenUsage)) {
          if (!isValidDateKey(day) || !rows || typeof rows !== 'object' || Array.isArray(rows)) continue;
          const cleanedRows = {};
          for (const [key, value] of Object.entries(rows)) {
            if (!value || typeof value !== 'object') continue;
            const buckets = {};
            if (value.buckets && typeof value.buckets === 'object') {
              for (const [minute, count] of Object.entries(value.buckets)) {
                if (/^\d+$/.test(minute) && Number.isFinite(count) && count >= 0) buckets[minute] = count;
              }
            }
            cleanedRows[key] = {
              tokensIn: Number.isFinite(value.tokensIn) && value.tokensIn >= 0 ? value.tokensIn : 0,
              tokensOut: Number.isFinite(value.tokensOut) && value.tokensOut >= 0 ? value.tokensOut : 0,
              buckets,
            };
          }
          tokenUsage[day] = cleanedRows;
        }
      }
    } catch (_) {
      // 首次启动或文件损坏时从空指标开始；读取本身不会创建生产文件。
    }
    loaded = true;
    maybeTrend();
    clearTrendTimer();
    trendTimer = setInterval(() => maybeTrend(), 10 * 60 * 1000);
    if (trendTimer.unref) trendTimer.unref();
  }

  function ensureLoaded() {
    if (!loaded) loadPersisted();
  }

  function persistedSnapshot() {
    const sampleObject = {};
    for (const [qualifiedId, rows] of samples) {
      prune(rows);
      if (rows.length) sampleObject[qualifiedId] = rows.slice(-WINDOW_MAX);
    }
    const emaObject = Object.fromEntries(ema);
    pruneTokenUsage();
    return { samples: sampleObject, ema: emaObject, trends, tokenUsage };
  }

  function persist(throwOnError = false) {
    try {
      writeAtomicJson(resolvedPath, persistedSnapshot(), { pretty: false, trailingNewline: false });
      dirty = false;
      return true;
    } catch (error) {
      if (throwOnError) throw error;
      return false;
    }
  }

  function flushNow(options_ = {}) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    ensureLoaded();
    dirty = false;
    return persist(options_.throwOnError === true);
  }

  function scheduleFlush() {
    dirty = true;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!dirty) return;
      dirty = false;
      persist(false);
    }, 15000);
    if (flushTimer.unref) flushTimer.unref();
  }

  function recordResult(qualifiedId, ok, latencyMs = 0, at = now()) {
    ensureLoaded();
    if (!qualifiedId) return;
    const timestamp = Number(at);
    if (!Number.isFinite(timestamp)) throw new TypeError('指标时间无效');
    let rows = samples.get(qualifiedId);
    if (!rows) {
      rows = [];
      samples.set(qualifiedId, rows);
    }
    rows.push({ ts: timestamp, ok: !!ok, latencyMs: Number(latencyMs) || 0 });
    if (rows.length > WINDOW_MAX) rows.splice(0, rows.length - WINDOW_MAX);

    const value = ema.get(qualifiedId);
    const success = ok ? 1 : 0;
    if (!value) {
      ema.set(qualifiedId, { success, latencyMs: Number(latencyMs) || 0, n: 1 });
    } else {
      value.n += 1;
      value.success = value.success * (1 - EMA_ALPHA) + success * EMA_ALPHA;
      value.latencyMs = value.latencyMs * (1 - EMA_ALPHA) + (Number(latencyMs) || 0) * EMA_ALPHA;
    }
    scheduleFlush();
  }

  function prune(rows, at = now()) {
    const cutoff = Number(at) - WINDOW_MS;
    while (rows.length && rows[0].ts < cutoff) rows.shift();
  }

  function calcStats(rows) {
    const okCount = rows.filter((row) => row.ok).length;
    const latencies = rows.filter((row) => row.ok).map((row) => row.latencyMs).sort((a, b) => a - b);
    const percentile = (ratio) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(ratio * latencies.length))] : null);
    return {
      n: rows.length,
      successRate: Math.round((okCount / rows.length) * 100),
      p50: percentile(0.5),
      p95: percentile(0.95),
      avgMs: Math.round(latencies.reduce((sum, value) => sum + value, 0) / Math.max(1, latencies.length)),
    };
  }

  function getHealth(qualifiedId, minSamples = 5, at = now()) {
    ensureLoaded();
    const rows = samples.get(qualifiedId);
    if (!rows?.length) return null;
    prune(rows, at);
    if (rows.length < minSamples) return null;
    return calcStats(rows);
  }

  function healthScore(health) {
    if (!health) return null;
    const rate = health.successRate / 100;
    const base = rate * rate * 100;
    const latencyPenalty = health.p50 == null ? 0 : Math.min(15, health.p50 / 2000);
    return Math.max(0, Math.round(base - latencyPenalty));
  }

  function getScore(qualifiedId, at = now()) {
    ensureLoaded();
    const value = ema.get(qualifiedId);
    if (value && value.n >= EMA_MIN_N) {
      return healthScore({ successRate: Math.round(value.success * 100), p50: Math.round(value.latencyMs) });
    }
    return healthScore(getHealth(qualifiedId, 5, at));
  }

  function snapshot(at = now()) {
    ensureLoaded();
    const timestamp = Number(at);
    if (!Number.isFinite(timestamp)) throw new TypeError('快照时间无效');
    const output = {};
    for (const [qualifiedId, rows] of samples) {
      prune(rows, timestamp);
      if (!rows.length) continue;
      const value = ema.get(qualifiedId);
      output[qualifiedId] = {
        ...calcStats(rows),
        score: getScore(qualifiedId, timestamp),
        ema: value ? { successRate: Math.round(value.success * 100), latencyMs: Math.round(value.latencyMs), n: value.n } : null,
      };
    }
    return output;
  }

  function recordTrend(at = now()) {
    ensureLoaded();
    const scores = {};
    for (const [qualifiedId, health] of Object.entries(snapshot(at))) scores[qualifiedId] = health.score;
    trends.push({ ts: Number(at), scores });
    if (trends.length > TRENDS_MAX) trends = trends.slice(-TRENDS_MAX);
    scheduleFlush();
  }

  function maybeTrend(at = now()) {
    ensureLoaded();
    const last = trends.length ? trends[trends.length - 1].ts : 0;
    if (Number(at) - last >= 60 * 60 * 1000) recordTrend(at);
  }

  function getTrends() {
    ensureLoaded();
    return clone(trends);
  }

  function tokenKey(day) {
    if (!tokenUsage[day]) tokenUsage[day] = {};
    return tokenUsage[day];
  }

  function recordTokens(providerName, modelId, tokensIn, tokensOut, at = now(), zone = timeZone) {
    ensureLoaded();
    if (!providerName || !modelId) return;
    const timestamp = Number(at);
    if (!Number.isFinite(timestamp)) throw new TypeError('token 指标时间无效');
    const input = Number(tokensIn) || 0;
    const output = Number(tokensOut) || 0;
    if (input < 0 || output < 0) throw new RangeError('token 数量不能为负数');

    const day = getDateKey(timestamp, zone);
    const dayRecord = tokenKey(day);
    const key = `${providerName}|${modelId}`;
    const record = dayRecord[key] || (dayRecord[key] = { tokensIn: 0, tokensOut: 0, buckets: {} });
    record.tokensIn += input;
    record.tokensOut += output;
    const minute = String(getEpochMinute(timestamp));
    record.buckets[minute] = (record.buckets[minute] || 0) + input + output;
    pruneTokenUsage(timestamp);
    scheduleFlush();
  }

  function pruneTokenUsage(at = now()) {
    const timestamp = Number(at);
    const days = Object.keys(tokenUsage).filter(isValidDateKey).sort();
    for (const day of Object.keys(tokenUsage)) {
      if (!isValidDateKey(day)) delete tokenUsage[day];
    }
    while (days.length > TOKEN_DAYS_MAX) delete tokenUsage[days.shift()];
    const minuteCutoff = timestamp - TOKEN_MINUTES_MAX;
    for (const rows of Object.values(tokenUsage)) {
      for (const record of Object.values(rows)) {
        if (!record?.buckets) continue;
        for (const [minute, count] of Object.entries(record.buckets)) {
          if (!/^\d+$/.test(minute) || Number(minute) < minuteCutoff) delete record.buckets[minute];
        }
      }
    }
  }

  function getTokenStat(providerName, modelId, at = now(), zone = timeZone) {
    ensureLoaded();
    const timestamp = Number(at);
    if (!Number.isFinite(timestamp)) throw new TypeError('token 查询时间无效');
    const key = `${providerName}|${modelId}`;
    const day = getDateKey(timestamp, zone);
    const todayRecord = tokenUsage[day]?.[key];
    const currentMinute = String(getEpochMinute(timestamp));
    const cutoff = timestamp - 60 * MINUTE_MS;
    let last60Minutes = 0;
    for (const [dayKey, rows] of Object.entries(tokenUsage)) {
      if (!isValidDateKey(dayKey) || !rows[key]?.buckets) continue;
      for (const [minute, count] of Object.entries(rows[key].buckets)) {
        const bucketTime = Number(minute);
        if (Number.isFinite(bucketTime) && bucketTime <= currentMinute && bucketTime + MINUTE_MS > cutoff) last60Minutes += Number(count) || 0;
      }
    }
    const currentMinuteTokens = Number(todayRecord?.buckets?.[currentMinute]) || 0;
    const tokensToday = (Number(todayRecord?.tokensIn) || 0) + (Number(todayRecord?.tokensOut) || 0);
    return {
      tokensCurrentMinute: currentMinuteTokens,
      tokensToday,
      tokensLast60Minutes: last60Minutes,
      // 兼容旧调用方与监控面板字段。
      tokensLastHour: last60Minutes,
    };
  }

  function resetTokens() {
    ensureLoaded();
    tokenUsage = {};
    flushNow({ throwOnError: true });
  }

  function close(options_ = {}) {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    clearTrendTimer();
    if (options_.flush) flushNow({ throwOnError: true });
  }

  // 供应商级窗口错误率：熔断判据用（连续失败 streak 会被任意一次成功清零，
  // 半数报错的渠道因此永不熔断）。按 provider 名聚合其下所有模型的样本。
  function getProviderWindow(providerName, at = now()) {
    ensureLoaded();
    const prefix = String(providerName || '') + '/';
    const rows = [];
    for (const [qualifiedId, list] of samples) {
      if (!qualifiedId.startsWith(prefix)) continue;
      for (const row of list) {
        if (row.ts >= Number(at) - WINDOW_MS) rows.push(row);
      }
    }
    if (!rows.length) return { n: 0, errorRate: 0, successRate: 100, sample: false };
    const failed = rows.filter((row) => !row.ok).length;
    return {
      n: rows.length,
      errors: failed,
      errorRate: failed / rows.length,
      successRate: Math.round(((rows.length - failed) / rows.length) * 100),
      sample: true,
    };
  }

  return {
    path: resolvedPath,
    timeZone,
    loadPersisted,
    flushNow,
    recordResult,
    getHealth,
    healthScore,
    getScore,
    getProviderWindow,
    snapshot,
    recordTrend,
    maybeTrend,
    getTrends,
    recordTokens,
    getTokenStat,
    resetTokens,
    getTokenUsageSnapshot: () => {
      ensureLoaded();
      return clone(tokenUsage);
    },
    close,
  };
}

// 顶层 API 保持兼容，同时采用懒加载：仅在生产实际调用时读取默认 metrics.json。
const defaultStore = createMetricsStore(PERSIST_PATH);

module.exports = {
  ...defaultStore,
  createMetricsStore,
  atomicWriteJson: writeAtomicJson,
  WINDOW_MS,
  WINDOW_MAX,
  EMA_ALPHA,
  EMA_MIN_N,
  TRENDS_MAX,
  PERSIST_PATH,
};
