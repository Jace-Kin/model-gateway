'use strict';

// 同步健康状态的纯逻辑：分级、间隔换算、下次到期时间。
// 抽成独立模块便于单元测试，避免把这些规则埋在 server.js 的副作用流程里。

function createSyncEntry() {
  return {
    running: false,
    status: 'idle', // idle | running | ok | degraded | error
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null,
    nextDueAt: null,
  };
}

function createSyncHealth() {
  return { models: createSyncEntry(), prices: createSyncEntry() };
}

// 把一轮模型同步结果分级：
// - 全部成功或仅因“未配置 Key”被跳过 → ok（渠道缺凭据由独立告警覆盖，不算同步故障）
// - 部分渠道真实失败 → degraded（警告）
// - 全部渠道真实失败 → error（严重）
function gradeModelSync(results) {
  const list = Array.isArray(results) ? results.filter(Boolean) : [];
  const hardFailed = list.filter((r) => r && r.ok === false && r.skipped !== true).length;
  if (list.length === 0) return { status: 'ok', lastError: null };
  if (hardFailed === 0) return { status: 'ok', lastError: null };
  if (hardFailed >= list.length) return { status: 'error', lastError: '全部渠道同步失败' };
  return { status: 'degraded', lastError: '部分渠道同步失败' };
}

function syncIntervalMs(cfg, kind) {
  const gateway = cfg && cfg.gateway ? cfg.gateway : {};
  const raw = kind === 'prices' ? Number(gateway.priceSyncHours) : Number(gateway.modelSyncHours);
  const fallback = kind === 'prices' ? 1 : 6;
  const hours = Number.isFinite(raw) && raw > 0 ? raw : fallback;
  return Math.max(0.5, hours) * 3600 * 1000;
}

function nextDueAt(cfg, kind, nowMs = Date.now()) {
  return new Date(nowMs + syncIntervalMs(cfg, kind)).toISOString();
}

// 统计总数时兼容历史遗留的 removed 数字与数组两种形态。
function removedCount(result) {
  if (!result) return 0;
  if (Array.isArray(result.removed)) return result.removed.length;
  const n = Number(result.removed);
  return Number.isFinite(n) ? n : 0;
}

function addedCount(result) {
  if (!result) return 0;
  if (Array.isArray(result.added)) return result.added.length;
  const n = Number(result.added);
  return Number.isFinite(n) ? n : 0;
}

module.exports = {
  createSyncEntry,
  createSyncHealth,
  gradeModelSync,
  syncIntervalMs,
  nextDueAt,
  removedCount,
  addedCount,
};
