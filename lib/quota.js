'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteJson: writeAtomicJson } = require('./atomic-file');
const { assertIanaTimeZone, getDateKey, isValidDateKey } = require('./time');

const STATE_PATH = process.env.MODEL_GATEWAY_STATE_PATH
  ? path.resolve(process.env.MODEL_GATEWAY_STATE_PATH)
  : path.join(__dirname, '..', 'state.json');

// 半开探测的绝对超时：探测请求若被上游前预检查跳过，超过该时间自动复位，避免供应商永久禁用。
const PROBE_TIMEOUT_MS = 60 * 1000;

function clone(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}

function createQuotaStore(filePath = STATE_PATH, options = {}) {
  if (filePath && typeof filePath === 'object') {
    options = filePath;
    filePath = options.filePath || STATE_PATH;
  }
  if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('状态路径必须是非空字符串');
  const resolvedPath = path.resolve(filePath);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const timeZone = options.timeZone || 'UTC';
  assertIanaTimeZone(timeZone);

  const state = {
    days: {},
    cooldowns: {},
    bans: {},
    banLevels: {},
    failStreak: {},
    history: [],
    tokens: [],
    syncStatus: {},
    officialQuota: {},
    newModels: [],
  };
  let dirty = false;
  let flushTimer = null;

  function snapshot() {
    return {
      days: clone(state.days),
      cooldowns: clone(state.cooldowns),
      bans: clone(state.bans),
      banLevels: clone(state.banLevels),
      failStreak: clone(state.failStreak),
      history: clone(state.history.slice(-500)),
      tokens: clone(state.tokens.slice(-2000)),
      officialQuota: clone(state.officialQuota),
      newModels: clone(state.newModels),
      syncStatus: clone(state.syncStatus),
    };
  }

  function persist(throwOnError = false) {
    try {
      writeAtomicJson(resolvedPath, snapshot());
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
    }, 2000);
    if (flushTimer.unref) flushTimer.unref();
  }

  function pruneOldDays() {
    const keys = Object.keys(state.days).filter(isValidDateKey).sort();
    for (const key of Object.keys(state.days)) {
      if (!isValidDateKey(key)) delete state.days[key];
    }
    while (keys.length > 30) delete state.days[keys.shift()];
  }

  function loadState() {
    try {
      const saved = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
      state.days = saved.days && typeof saved.days === 'object' && !Array.isArray(saved.days) ? saved.days : {};
      state.cooldowns = saved.cooldowns && typeof saved.cooldowns === 'object' ? saved.cooldowns : {};
      state.bans = saved.bans && typeof saved.bans === 'object' ? saved.bans : {};
      state.banLevels = saved.banLevels && typeof saved.banLevels === 'object' ? saved.banLevels : {};
      state.failStreak = saved.failStreak && typeof saved.failStreak === 'object' ? saved.failStreak : {};
      state.history = Array.isArray(saved.history) ? saved.history : [];
      state.tokens = (Array.isArray(saved.tokens) ? saved.tokens : []).filter((row) => row && isValidDateKey(row.day));
      state.syncStatus = saved.syncStatus && typeof saved.syncStatus === 'object' ? saved.syncStatus : {};
      state.officialQuota = saved.officialQuota && typeof saved.officialQuota === 'object' ? saved.officialQuota : {};
      state.newModels = Array.isArray(saved.newModels) ? saved.newModels : [];
    } catch (_) {
      // 首次启动或状态文件不可读时使用空状态；不会创建/覆盖文件，直到发生实际变更。
    }
    pruneOldDays();
  }

  function today() {
    return getDateKey(now(), timeZone);
  }

  function getDay() {
    const day = today();
    if (!state.days[day]) {
      state.days[day] = {};
      pruneOldDays();
    }
    return state.days[day];
  }

  function recordCall(providerName, ok, tokensIn = 0, tokensOut = 0, modelInfo = null, costUsd = 0) {
    if (!providerName) return;
    const day = getDay();
    if (!day[providerName]) day[providerName] = { calls: 0, errors: 0, tokensIn: 0, tokensOut: 0, freeCalls: 0, models: {} };
    const record = day[providerName];
    record.calls += 1;
    if (!ok) record.errors += 1;
    record.tokensIn += Number(tokensIn) || 0;
    record.tokensOut += Number(tokensOut) || 0;
    if (costUsd) record.usd = (record.usd || 0) + costUsd;
    if (modelInfo?.priceIn != null) record.priceIn = modelInfo.priceIn;
    if (modelInfo?.priceOut != null) record.priceOut = modelInfo.priceOut;
    if (modelInfo?.billingMode) record.billingMode = modelInfo.billingMode;
    if (ok && modelInfo?.free) record.freeCalls = (record.freeCalls || 0) + 1;
    if (ok && modelInfo?.id) {
      if (!record.models) record.models = {};
      const model = record.models[modelInfo.id] || (record.models[modelInfo.id] = { calls: 0, tokensIn: 0, tokensOut: 0 });
      model.calls += 1;
      model.tokensIn += Number(tokensIn) || 0;
      model.tokensOut += Number(tokensOut) || 0;
      if (costUsd) model.usd = (model.usd || 0) + costUsd;
      if (modelInfo.priceIn != null) model.priceIn = modelInfo.priceIn;
      if (modelInfo.priceOut != null) model.priceOut = modelInfo.priceOut;
      if (modelInfo.billingMode) model.billingMode = modelInfo.billingMode;
      if (modelInfo.free) model.free = true;
    }
    if (!ok) {
      state.failStreak[providerName] = (state.failStreak[providerName] || 0) + 1;
      const ban = state.bans[providerName];
      if (ban?.probing) {
        ban.probing = false;
        ban.level = (ban.level || 1) + 1;
        const duration = Math.min((ban.baseMinutes || 10) * Math.pow(2, ban.level - 1), 360);
        ban.until = now() + duration * 60000;
        ban.reason = `半开探测失败，熔断升级第 ${ban.level} 级，禁用 ${duration} 分钟`;
        state.banLevels[providerName] = ban.level;
      }
    } else {
      delete state.failStreak[providerName];
      delete state.bans[providerName];
      delete state.banLevels[providerName];
    }
    scheduleFlush();
  }

  function getDayStat(providerName) {
    return clone(getDay()[providerName] || { calls: 0, errors: 0, tokensIn: 0, tokensOut: 0, freeCalls: 0, models: {} });
  }

  function checkAutoBan(providerName, threshold, minutes) {
    if (!threshold) return null;
    const streak = state.failStreak[providerName] || 0;
    if (streak < threshold) return null;
    const level = Math.min((state.banLevels[providerName] || 0) + 1, 6);
    const duration = Math.min(minutes * Math.pow(2, level - 1), 360);
    state.bans[providerName] = {
      until: now() + duration * 60000,
      reason: `连续失败 ${streak} 次，熔断第 ${level} 级，禁用 ${duration} 分钟`,
      level,
      baseMinutes: minutes,
      probing: false,
    };
    state.banLevels[providerName] = level;
    delete state.failStreak[providerName];
    scheduleFlush();
    return clone(state.bans[providerName]);
  }

  // 滑动窗口错误率熔断：样本充足且错误率超阈时禁用（半开探测与指数升级与 streak 通道一致）
  function banByErrorRate(providerName, win, minutes) {
    const level = Math.min((state.banLevels[providerName] || 0) + 1, 6);
    const duration = Math.min(minutes * Math.pow(2, level - 1), 360);
    const pct = Math.round(win.errorRate * 100);
    state.bans[providerName] = {
      until: now() + duration * 60000,
      reason: `窗口错误率 ${pct}%（${win.errors}/${win.n} 次），熔断第 ${level} 级，禁用 ${duration} 分钟`,
      level,
      baseMinutes: minutes,
      probing: false,
      trigger: 'error-rate',
    };
    state.banLevels[providerName] = level;
    scheduleFlush();
    return clone(state.bans[providerName]);
  }

  function getBan(providerName) {
    const ban = state.bans[providerName];
    if (!ban) return { blocked: false };
    if (ban.until > now()) return { ...clone(ban), blocked: true };
    // 半开探测有绝对超时：探测请求可能在到达上游前被冷却/额度/日限等预检查跳过，
    // 若没有超时复位，probing 会永久卡住、供应商被永久禁用。
    if (ban.probing) {
      const probingStale = !ban.probingSince || (now() - ban.probingSince > PROBE_TIMEOUT_MS);
      if (!probingStale) return { ...clone(ban), blocked: true, reason: '半开探测已在进行' };
      ban.probing = false; // 超时或历史残留（无 probingSince）→ 允许重新探测
      ban.reason = (ban.reason || '') + ' → 半开探测超时，重试中';
    }
    ban.probing = true;
    ban.probingSince = now();
    ban.reason = (ban.reason || '') + ' → 半开探测中';
    scheduleFlush();
    return { blocked: false, probe: true };
  }

  function clearBan(providerName) {
    delete state.bans[providerName];
    delete state.banLevels[providerName];
    delete state.failStreak[providerName];
    scheduleFlush();
  }

  function recordCooldown(providerName, untilMs) {
    state.cooldowns[providerName] = untilMs;
    scheduleFlush();
  }

  function getCooldown(providerName) {
    const until = state.cooldowns[providerName] || 0;
    if (until <= now()) {
      if (until) {
        delete state.cooldowns[providerName];
        scheduleFlush();
      }
      return 0;
    }
    return until;
  }

  function recordHistory(entry) {
    state.history.push({ ts: now(), ...entry });
    if (state.history.length > 500) state.history = state.history.slice(-500);
    scheduleFlush();
  }

  function recordTokenUsage(tokenKeyId, tokensIn, tokensOut, ok, costUsd = 0) {
    if (!tokenKeyId) return;
    const day = today();
    let record = state.tokens.find((row) => row.keyId === tokenKeyId && row.day === day);
    if (!record) {
      record = { keyId: tokenKeyId, day, calls: 0, tokensIn: 0, tokensOut: 0, errors: 0 };
      state.tokens.push(record);
      if (state.tokens.length > 2000) state.tokens = state.tokens.slice(-2000);
    }
    record.calls += 1;
    record.tokensIn += Number(tokensIn) || 0;
    record.tokensOut += Number(tokensOut) || 0;
    if (costUsd) record.usd = (record.usd || 0) + costUsd;
    if (!ok) record.errors += 1;
    scheduleFlush();
  }

  function getTokenUsage(keyId) {
    const rows = state.tokens.filter((row) => isValidDateKey(row.day) && (!keyId || row.keyId === keyId));
    const total = rows.reduce((accumulator, row) => ({
      calls: accumulator.calls + (Number(row.calls) || 0),
      tokensIn: accumulator.tokensIn + (Number(row.tokensIn) || 0),
      tokensOut: accumulator.tokensOut + (Number(row.tokensOut) || 0),
      errors: accumulator.errors + (Number(row.errors) || 0),
      usd: accumulator.usd + (Number(row.usd) || 0),
    }), { calls: 0, tokensIn: 0, tokensOut: 0, errors: 0, usd: 0 });
    return { rows: clone(rows), total };
  }

  function resetTokenUsage(keyId) {
    const before = state.tokens.length;
    state.tokens = keyId ? state.tokens.filter((row) => row.keyId !== keyId) : [];
    const removed = before - state.tokens.length;
    flushNow({ throwOnError: true });
    return removed;
  }

  function getSummary() {
    const weekAgo = now() - 7 * 86400000;
    return {
      day: clone(getDay()),
      cooldowns: clone(state.cooldowns),
      bans: clone(state.bans),
      failStreak: clone(state.failStreak),
      history: clone(state.history.slice(-50)),
      newModels: clone(state.newModels.filter((entry) => entry.ts >= weekAgo)),
    };
  }

  // 返回请求历史（最多 state.history 上限）。limit 缺省返回全部（≤500 条）。
  function getHistory(limit) {
    const h = state.history;
    return clone(limit ? h.slice(-limit) : h);
  }

  function recordOfficialQuota(providerName, result) {
    state.officialQuota[providerName] = { ts: now(), result: clone(result) };
    scheduleFlush();
  }

  function getOfficialQuota(providerName) {
    return clone(state.officialQuota[providerName] || null);
  }

  function resetAllStats() {
    state.days = {};
    state.cooldowns = {};
    state.bans = {};
    state.banLevels = {};
    state.failStreak = {};
    state.history = [];
    state.tokens = [];
    flushNow({ throwOnError: true });
  }

  function recordNewModels(providerName, ids) {
    if (!ids?.length) return;
    const timestamp = now();
    for (const id of ids) {
      const exists = state.newModels.some((entry) => entry.provider === providerName && entry.model === id);
      if (!exists) state.newModels.push({ ts: timestamp, provider: providerName, model: id });
    }
    const cutoff = timestamp - 30 * 86400000;
    state.newModels = state.newModels.filter((entry) => entry.ts >= cutoff).slice(-500);
    scheduleFlush();
  }

  function getNewModels(days = 7) {
    const cutoff = now() - days * 86400000;
    return clone(state.newModels.filter((entry) => entry.ts >= cutoff));
  }

  function exportDays(cutoff) {
    const output = {};
    for (const [day, providers] of Object.entries(state.days)) {
      if (!isValidDateKey(day) || day < cutoff) continue;
      output[day] = clone(providers);
    }
    return output;
  }

  function recordSync(provider, kind, result = {}) {
    const slot = state.syncStatus[provider] || (state.syncStatus[provider] = {});
    const previous = slot[kind];
    const timestamp = new Date(now()).toISOString();
    const status = result.ok ? 'ok' : result.skipped ? 'skipped' : 'error';
    const http = String(result.error || '').match(/\b(?:HTTP\s*)?([45]\d{2})\b/) || String(result.err || '').match(/\bHTTP (\d{3})\b/);
    const error = result.ok
      ? null
      : result.skipped
        ? (result.error === '未配置自有价格源' ? '未配置自有价格源' : '未配置凭据')
        : http
          ? 'HTTP ' + http[1]
          : /timeout|超时/i.test(result.error || '')
            ? '请求超时'
            : '同步失败（上游响应或解析异常）';
    slot[kind] = {
      status,
      lastAttemptAt: timestamp,
      lastSuccessAt: result.ok ? timestamp : previous?.lastSuccessAt || null,
      error,
      added: Array.isArray(result.added) ? result.added.length : 0,
      removed: result.removed || 0,
      total: result.total || 0,
    };
    scheduleFlush();
    return clone(slot[kind]);
  }

  function getSyncStatus() {
    return clone(state.syncStatus);
  }

  function close() {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
  }

  return {
    path: resolvedPath,
    timeZone,
    getSnapshot: snapshot,
    snapshot,
    recordSync,
    getSyncStatus,
    flushNow,
    loadState,
    recordCall,
    getDayStat,
    recordCooldown,
    getCooldown,
    recordHistory,
    getSummary,
    getHistory,
    checkAutoBan,
    banByErrorRate,
    getBan,
    clearBan,
    recordTokenUsage,
    getTokenUsage,
    resetTokenUsage,
    resetAllStats,
    recordOfficialQuota,
    getOfficialQuota,
    recordNewModels,
    getNewModels,
    exportDays,
    close,
  };
}

const defaultStore = createQuotaStore(STATE_PATH);

module.exports = {
  ...defaultStore,
  createQuotaStore,
  STATE_PATH,
};
