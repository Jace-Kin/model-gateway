'use strict';

const crypto = require('crypto');
const { maskKey } = require('./http');

function adminTokenFingerprint(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function listTokensForAdmin(tokens, getTokenUsage) {
  const output = [];
  for (const token of tokens) {
    const usage = getTokenUsage(token.id).total;
    output.push({
      id: token.id,
      name: token.name,
      keyMasked: maskKey(token.key),
      enabled: token.enabled !== false,
      expiresAt: token.expiresAt || null,
      quotaType: token.quotaType || null,
      quotaLimit: token.quotaLimit ?? null,
      allowedModels: token.allowedModels || [],
      rpm: token.rpm ?? null,
      createdAt: token.createdAt || null,
      used: usage,
    });
  }
  return output;
}

function buildStats(disk = {}, tokensForAdmin = []) {
  const today = new Date().toISOString().slice(0, 10);
  const day = (disk.days || {})[today] || {};
  const providerRows = Object.entries(day).map(([name, value]) => ({ name, ...value }));
  const todayTotals = providerRows.reduce((totals, row) => ({
    calls: totals.calls + row.calls,
    errors: totals.errors + row.errors,
    tokensIn: totals.tokensIn + row.tokensIn,
    tokensOut: totals.tokensOut + row.tokensOut,
    usd: (totals.usd || 0) + (row.usd || 0),
  }), { calls: 0, errors: 0, tokensIn: 0, tokensOut: 0, usd: 0 });

  const history = disk.history || [];
  const okCount = history.filter((entry) => entry.ok).length;
  const avgLatency = history.length
    ? Math.round(history.reduce((sum, entry) => sum + (entry.latencyMs || 0), 0) / history.length)
    : 0;

  const byModel = {};
  for (const entry of history) {
    if (!entry.used) continue;
    if (!byModel[entry.used]) {
      byModel[entry.used] = { model: entry.used, calls: 0, errors: 0, tokensIn: 0, tokensOut: 0, totalMs: 0 };
    }
    byModel[entry.used].calls += 1;
    if (!entry.ok) byModel[entry.used].errors += 1;
    byModel[entry.used].tokensIn += entry.tokensIn || 0;
    byModel[entry.used].tokensOut += entry.tokensOut || 0;
    byModel[entry.used].totalMs += entry.latencyMs || 0;
  }
  const models = Object.values(byModel)
    .sort((left, right) => right.calls - left.calls)
    .slice(0, 15)
    .map((row) => ({ ...row, avgMs: Math.round(row.totalMs / Math.max(1, row.calls)) }));

  const tasks = {};
  for (const entry of history) tasks[entry.taskType || '-'] = (tasks[entry.taskType || '-'] || 0) + 1;

  return {
    today: {
      ...todayTotals,
      successRate: todayTotals.calls ? Math.round((1 - todayTotals.errors / todayTotals.calls) * 100) : null,
    },
    providers: providerRows,
    models,
    tasks,
    historyStats: { count: history.length, okCount, avgLatency },
    tokens: tokensForAdmin.map((token) => ({
      name: token.name,
      used: token.used,
      quotaType: token.quotaType,
      quotaLimit: token.quotaLimit,
    })),
  };
}

// 供应商模型表单保存时的字段回补（纯函数）。
// 模型编辑表单不提交 priceSource/promo/发布日期等由文档站同步写入的字段，
// 若直接覆盖会抹掉同步结果。这里按 model id 从旧条目回补这些“表单不可见的同步字段”。
// 明确定义：表单提交（字段 !== undefined）优先，表单未带的才回补。
const SYNC_OWNED_MODEL_FIELDS = [
  'priceSource', 'releasedAt', 'releasedAtStatus', 'releasedAtSource', 'releasedAtURL',
  'datePrecision', 'dateNote', 'unverifiedReleasedAt',
  'promoFree', 'promoDiscount', 'promoText',
];

function mergeProviderModels(incomingModels, existingModels) {
  const prevById = new Map((existingModels || []).map((m) => [m.id, m]));
  return (incomingModels || existingModels || []).map((m) => {
    const prev = prevById.get(m.id);
    if (!prev) return { ...m };
    const merged = { ...m };
    for (const k of SYNC_OWNED_MODEL_FIELDS) {
      if (merged[k] === undefined && prev[k] !== undefined) merged[k] = prev[k];
    }
    // 表单没填价格但旧条目有 → 回补（仅当 priceSource 未被表单改动且旧值不是自动价）
    if (merged.priceIn == null && merged.priceOut == null && prev.priceIn != null
      && merged.priceSource === undefined && prev.priceSource !== 'auto') {
      merged.priceIn = prev.priceIn;
      merged.priceOut = prev.priceOut;
    }
    return merged;
  });
}

module.exports = { adminTokenFingerprint, listTokensForAdmin, buildStats, mergeProviderModels, SYNC_OWNED_MODEL_FIELDS };
