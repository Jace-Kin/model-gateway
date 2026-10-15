'use strict';
// 模型目录同步安全纯函数：默认只增不删；删除必须由显式 prune + 连续缺失阈值触发。

const crypto = require('crypto');

const DEFAULTS = Object.freeze({
  missingThreshold: 3,
  shortListRatio: 0.5,
  pruneCoverage: 0.8,
});

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function modelId(model) {
  return String(model && typeof model === 'object' ? model.id : model || '').trim();
}

function normalizeIds(upstream) {
  const ids = [];
  const seen = new Set();
  for (const item of Array.isArray(upstream) ? upstream : []) {
    const id = modelId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push({ id, upstream: item });
  }
  return ids;
}

function createNewModel(id, metadata = {}, now = Date.now()) {
  const at = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  return {
    id: String(id),
    context: null,
    output: null,
    vision: /(-vl|-vision|vision|omni|-4v)/i.test(String(id)),
    tags: /^stealth\//i.test(String(id)) ? ['stealth/ 内测系列：官方 API 目录在列但官网已隐藏，公开渠道不可见'] : [],
    priceIn: null,
    priceOut: null,
    priceSource: 'no-public-price',
    missingSyncs: 0,
    firstSeenAt: at,
    ...clone(metadata),
    id: String(id),
    priceIn: null,
    priceOut: null,
    priceSource: 'no-public-price',
    missingSyncs: 0,
  };
}

// 动态补全目录元数据：从上游 /v1/models 的字段填充缺失的 context/output。
// 只填缺失值（null/0），不覆盖已有值，避免破坏手动设置或价格同步写入的上下文。
const CATALOG_METADATA_MAP = [
  ['context_window', 'context'],
  ['max_input_tokens', 'context'],
  ['max_context', 'context'],
  ['context', 'context'],
  ['max_output', 'output'],
  ['output', 'output'],
  ['max_output_tokens', 'output'],
];

function fillCatalogMetadata(model, meta) {
  if (!model || !meta || typeof meta !== 'object') return model;
  let next = null;
  for (const [srcKey, dstKey] of CATALOG_METADATA_MAP) {
    const raw = meta[srcKey];
    const num = Number(raw);
    if (!Number.isInteger(num) || num <= 0) continue;
    const target = next || (next = clone(model));
    if (target[dstKey] == null || target[dstKey] === 0) {
      target[dstKey] = num;
    }
  }
  return next || model;
}

function isProtectedModel(model) {
  if (!model || typeof model !== 'object') return true;
  if (model.pinned === true || model.manual === true || model.addedBy === 'manual' || model.source === 'manual') return true;
  const type = String(model.type || model.modality || '').toLowerCase();
  if (type && !/^(chat|chat-completion|completion|generate|generation)$/.test(type)) return true;
  if (Array.isArray(model.types) && model.types.length && !model.types.some((t) => /chat|completion|generate/i.test(String(t)))) return true;
  if (Array.isArray(model.modalities) && model.modalities.length && !model.modalities.some((t) => /^(text|chat|completion|generate)$/i.test(String(t)))) return true;
  if (Array.isArray(model.capabilities) && model.capabilities.length && !model.capabilities.some((t) => /chat|completion|generate|text/i.test(String(t)))) return true;
  return false;
}

function protectionReason(model) {
  if (model?.pinned === true) return 'pinned';
  if (model?.manual === true || model?.addedBy === 'manual' || model?.source === 'manual') return 'manual';
  const type = String(model?.type || model?.modality || '').toLowerCase();
  if (type && !/^(chat|chat-completion|completion|generate|generation)$/.test(type)) return 'non-chat';
  if (Array.isArray(model?.types) && model.types.length && !model.types.some((t) => /chat|completion|generate/i.test(String(t)))) return 'non-chat';
  if (Array.isArray(model?.modalities) && model.modalities.length && !model.modalities.some((t) => /^(text|chat|completion|generate)$/i.test(String(t)))) return 'non-chat';
  if (Array.isArray(model?.capabilities) && model.capabilities.length && !model.capabilities.some((t) => /chat|completion|generate|text/i.test(String(t)))) return 'non-chat';
  return 'protected';
}

function createModelSyncSnapshot(models) {
  const data = clone(Array.isArray(models) ? models : []);
  const json = JSON.stringify(data);
  return {
    id: crypto.createHash('sha256').update(json).digest('hex'),
    createdAt: new Date().toISOString(),
    models: data,
  };
}

function restoreModelSyncSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.models)) throw new Error('invalid model sync snapshot');
  return clone(snapshot.models);
}

function planModelSync(currentModels, upstreamModels, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const current = Array.isArray(currentModels) ? currentModels : [];
  const uniqueUpstream = normalizeIds(upstreamModels);
  const upstreamById = new Map(uniqueUpstream.map((x) => [x.id, x.upstream]));
  const upstreamSet = new Set(upstreamById.keys());
  const parsedNow = opts.now instanceof Date
    ? opts.now.getTime()
    : (typeof opts.now === 'string' ? Date.parse(opts.now) : Number(opts.now || Date.now()));
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const result = {
    ok: true,
    trusted: opts.trusted !== false,
    changed: false,
    skipped: false,
    reason: null,
    added: [],
    stale: [],
    removed: [],
    removalBlocked: [],
    coverage: current.length ? uniqueUpstream.length / new Set(current.map(modelId).filter(Boolean)).size : 1,
    models: clone(current),
  };

  if (!result.trusted) {
    result.skipped = true;
    result.reason = 'untrusted-snapshot';
    return result;
  }
  if (!uniqueUpstream.length) {
    result.skipped = true;
    result.reason = 'empty-upstream';
    return result;
  }
  const distinctCurrent = new Set(current.map(modelId).filter(Boolean)).size;
  const shortThreshold = Math.max(
    Number(opts.minimumSnapshotSize) || 1,
    Math.ceil(distinctCurrent * Number(opts.shortListRatio)),
  );
  if (distinctCurrent >= 3 && uniqueUpstream.length < Math.max(2, shortThreshold)) {
    result.skipped = true;
    result.reason = 'short-upstream';
    return result;
  }

  const existingById = new Map();
  for (const model of current) {
    const id = modelId(model);
    if (id && !existingById.has(id)) existingById.set(id, model);
  }

  for (const { id, upstream } of uniqueUpstream) {
    const existing = existingById.get(id);
    if (existing) {
      // 动态补全目录元数据：仅填充缺失的 context/output（不覆盖已有治理值，价格/日期/tags 不动）
      const meta = upstream && typeof upstream === 'object' && !Array.isArray(upstream) ? upstream : {};
      const next = fillCatalogMetadata(existing, meta);
      if (next !== existing) existingById.set(id, next);
      continue;
    }
    const metadata = upstream && typeof upstream === 'object' && !Array.isArray(upstream) ? upstream : {};
    const next = createNewModel(id, metadata, nowIso);
    existingById.set(id, next);
    result.added.push(id);
  }

  const pruneRequested = opts.manualPrune === true || opts.prune === true || opts.mode === 'prune';
  const coverageOk = result.coverage >= Number(opts.pruneCoverage);
  const threshold = Math.max(1, Number(opts.missingThreshold) || DEFAULTS.missingThreshold);
  const nextModels = [];
  for (const [id, model] of existingById) {
    if (upstreamSet.has(id)) {
      const missing = Number.isInteger(model.missingSyncs) && model.missingSyncs > 0 ? model.missingSyncs : 0;
      if (missing || model.staleSince) {
        const next = clone(model);
        delete next.missingSyncs;
        delete next.staleSince;
        delete next.deletionCandidate;
        nextModels.push(next);
      } else {
        nextModels.push(model);
      }
      continue;
    }

    const count = (Number.isInteger(model.missingSyncs) ? model.missingSyncs : 0) + 1;
    const stale = clone(model);
    stale.missingSyncs = count;
    if (!stale.staleSince) stale.staleSince = nowIso;
    result.stale.push({ id, missingSyncs: count, staleSince: stale.staleSince });
    const reason = isProtectedModel(model) ? protectionReason(model) : null;
    if (reason) {
      result.removalBlocked.push({ id, reason, missingSyncs: count });
      nextModels.push(stale);
      continue;
    }
    if (!pruneRequested) {
      nextModels.push(stale);
      continue;
    }
    if (!coverageOk) {
      result.removalBlocked.push({ id, reason: 'insufficient-coverage', missingSyncs: count });
      nextModels.push(stale);
      continue;
    }
    if (count < threshold) {
      result.removalBlocked.push({ id, reason: 'missing-threshold', missingSyncs: count });
      nextModels.push(stale);
      continue;
    }
    result.removed.push(id);
  }

  result.models = nextModels;
  result.changed = JSON.stringify(nextModels) !== JSON.stringify(current);
  return result;
}

module.exports = {
  DEFAULTS,
  createNewModel,
  isProtectedModel,
  protectionReason,
  createModelSyncSnapshot,
  restoreModelSyncSnapshot,
  planModelSync,
};
