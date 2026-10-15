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

// 成本报表投影：把 quota 导出的按天/渠道/模型用量表，结合模型索引与官方价换算 USD。
// 纯函数（依赖注入 modelIndex / calcCostUsd），便于单元测试。
function buildCostReport(allDays, cfg, modelIndex, calcCostUsd) {
  const byProvider = {};
  let totalUsd = 0;
  let paidUsd = 0;
  for (const [, provs] of Object.entries(allDays || {})) {
    for (const [pname, pd] of Object.entries(provs)) {
      const prov = cfg.providers.find((x) => x.name === pname);
      if (!prov) continue;
      const slot = (byProvider[pname] ||= { calls: 0, tokensIn: 0, tokensOut: 0, usd: 0, byModel: {} });
      for (const [mid, md] of Object.entries(pd.models || {})) {
        const entry = modelIndex.byQualified.get(pname + '/' + mid);
        const snapshotUsd = Number(md.usd);
        const usd = Number.isFinite(snapshotUsd)
          ? snapshotUsd
          : entry
            ? calcCostUsd(entry, md.tokensIn || 0, md.tokensOut || 0)
            : ((md.priceIn || 0) * (md.tokensIn || 0) + (md.priceOut || 0) * (md.tokensOut || 0)) / 1e6;
        const costKnown = Number.isFinite(snapshotUsd) || (md.priceIn != null || md.priceOut != null) || !!entry;
        if (!costKnown) slot.unpriced = (slot.unpriced || 0) + (md.calls || 0);
        slot.calls += md.calls || 0;
        slot.tokensIn += md.tokensIn || 0;
        slot.tokensOut += md.tokensOut || 0;
        slot.usd += usd;
        slot.byModel[mid] = (slot.byModel[mid] || 0) + usd;
        totalUsd += usd;
        if (prov.tier !== 'subscription' && !(entry && entry.free)) paidUsd += usd;
      }
    }
  }
  return { byProvider, totalUsd, paidUsd };
}

// /admin/api/state 的渠道投影（纯函数）。summary 来自 quota.getSummary()；
// deps 注入 maskKey / isFreeModel / quota 访问器，便于单元测试。
function buildProvidersState(cfg, summary, deps = {}) {
  const {
    maskKey = (x) => x,
    isFreeModel = () => false,
    getOfficialQuota = () => null,
    getCooldown = () => null,
    getBan = () => null,
    now = Date.now,
  } = deps;
  return cfg.providers.map((p) => {
    const q = getOfficialQuota(p.name);
    const b = getBan(p.name);
    return {
      name: p.name,
      displayName: p.displayName,
      baseURL: p.baseURL,
      apiKeyMasked: p.apiKey ? maskKey(p.apiKey) : (p.type === 'oauth' ? 'OAuth' : ''),
      keyCount: (p.keys || []).length,
      type: p.type || 'apikey',
      tier: p.tier || (p.type === 'oauth' ? 'subscription' : null),
      oauthExpiry: p.type === 'oauth' && p.oauth ? (p.oauth.expiresAt || null) : null,
      enabled: !!p.enabled,
      officialQuota: q ? { ...q.result, ageMs: now() - q.ts } : null,
      weight: p.weight || 1,
      dailyLimit: p.dailyLimit,
      minIntervalMs: p.minIntervalMs || 0,
      tpmLimit: p.tpmLimit || null,
      tpdLimit: p.tpdLimit || null,
      cooldownUntil: getCooldown(p.name) || null,
      ban: b?.blocked ? b : null,
      todayCalls: (summary.day[p.name] || { calls: 0 }).calls,
      todayErrors: (summary.day[p.name] || { errors: 0 }).errors,
      todayFreeCalls: (summary.day[p.name] || { freeCalls: 0 }).freeCalls || 0,
      models: (p.models || []).map((m) => ({
        id: m.id,
        free: isFreeModel(m),
        vision: !!m.vision,
        type: m.type || 'chat',
        context: m.context || null,
        output: m.output || null,
        tags: m.tags || [],
        priceIn: m.priceIn ?? null,
        priceOut: m.priceOut ?? null,
      })),
    };
  });
}

module.exports = {
  adminTokenFingerprint,
  listTokensForAdmin,
  buildStats,
  mergeProviderModels,
  buildCostReport,
  buildProvidersState,
  SYNC_OWNED_MODEL_FIELDS,
};
