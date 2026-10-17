'use strict';
// ============ 活动中心：促销聚合投影（自动 + 人工） ============
// 自动活动来自渠道模型条目的促销字段（promoFree/promoDiscount/promoText/promoSince/promoEndAt/promoEndedAt），
// 由 docsprice 价格同步从供应商官方源写入；人工活动来自 config.json 顶层 promotions 数组。
// 纯函数 + 依赖注入（feed / now），便于单元测试，无网络依赖。

const MANUAL_TYPES = new Set(['free', 'discount', 'coupon', 'other']);
const STATUS_RANK = { active: 0, upcoming: 1, expired: 2, ended: 3 };

function nowIso(now) {
  return new Date(now).toISOString();
}

function parseIso(value) {
  if (value == null || value === '') return null;
  const ts = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

// 自动活动状态：
//   promoFree/promoDiscount 仍存在 → 促销进行中；若已知结束时间已过 → expired（等待价格同步恢复标准价）
//   否则若记录过 promoEndedAt → ended（历史活动）
function autoStatus(model, now) {
  const active = !!(model.promoFree || model.promoDiscount);
  if (active) {
    const endTs = model.promoEndAt ? Date.parse(model.promoEndAt) : NaN;
    return Number.isFinite(endTs) && endTs <= now ? 'expired' : 'active';
  }
  return model.promoEndedAt ? 'ended' : null;
}

function manualStatus(promo, now) {
  if (promo.enabled === false) return 'disabled';
  const startTs = promo.startAt ? Date.parse(promo.startAt) : NaN;
  const endTs = promo.endAt ? Date.parse(promo.endAt) : NaN;
  if (Number.isFinite(startTs) && startTs > now) return 'upcoming';
  if (Number.isFinite(endTs) && endTs < now) return 'ended';
  return 'active';
}

// 规范化人工活动条目（服务端保存前清洗，防止脏数据落盘）。
function normalizeManualPromotion(input, now = Date.now()) {
  const p = input && typeof input === 'object' ? { ...input } : {};
  const type = String(p.type || 'other');
  p.type = MANUAL_TYPES.has(type) ? type : 'other';
  p.title = String(p.title || '').trim().slice(0, 200);
  p.description = String(p.description || '').trim().slice(0, 2000) || null;
  p.provider = String(p.provider || '').trim().slice(0, 100) || null;
  p.model = String(p.model || '').trim().slice(0, 200) || null;
  p.discountPct = Number.isFinite(Number(p.discountPct)) ? Math.min(100, Math.max(0, Number(p.discountPct))) : null;
  p.startAt = parseIso(p.startAt);
  p.endAt = parseIso(p.endAt);
  p.sourceURL = /^https?:\/\//i.test(String(p.sourceURL || '')) ? String(p.sourceURL).trim().slice(0, 1000) : null;
  p.enabled = p.enabled !== false;
  p.id = String(p.id || '').trim() || null;
  p.createdAt = p.createdAt || nowIso(now);
  p.updatedAt = nowIso(now);
  return p;
}

// 人工活动条目校验（返回错误字符串数组）。
function validateManualPromotion(promo) {
  const errors = [];
  if (!promo || typeof promo !== 'object') return ['活动必须是对象'];
  if (!promo.title) errors.push('活动标题必填');
  if (promo.startAt && promo.endAt && Date.parse(promo.startAt) > Date.parse(promo.endAt)) {
    errors.push('开始时间不能晚于结束时间');
  }
  if (promo.provider && promo.model && promo.model.includes('/') && !promo.model.startsWith(`${promo.provider}/`)) {
    errors.push('model 与 provider 不一致（限定写法应以 provider/ 开头）');
  }
  return errors;
}

// 促销状态快照：同步前/后对比用（Map: qualified → 促销状态）。
function snapshotPromoStates(cfg) {
  const map = new Map();
  for (const provider of cfg.providers || []) {
    for (const model of provider.models || []) {
      const active = !!(model.promoFree || model.promoDiscount);
      if (!active && !model.promoEndedAt) continue;
      map.set(`${provider.name}/${model.id}`, {
        active,
        type: model.promoFree ? 'free' : (model.promoDiscount ? 'discount' : null),
        text: model.promoText || null,
        promoSince: model.promoSince || null,
        promoEndAt: model.promoEndAt || null,
        promoEndedAt: model.promoEndedAt || null,
      });
    }
  }
  return map;
}

// 对比同步前后的促销状态，返回 { started, ended } 变化列表。
function diffPromoStates(cfg, previous, now = Date.now()) {
  const current = snapshotPromoStates(cfg);
  const started = [];
  const ended = [];
  for (const [qualified, state] of current) {
    const before = previous ? previous.get(qualified) : null;
    if (state.active && !(before && before.active)) {
      started.push({ qualified, type: state.type, text: state.text, promoSince: state.promoSince, detectedAt: nowIso(now) });
    } else if (!state.active && before && before.active) {
      ended.push({ qualified, type: before.type, text: before.text, promoEndedAt: state.promoEndedAt, detectedAt: nowIso(now) });
    }
  }
  return { started, ended };
}

// 活动中心聚合投影：自动促销 + 人工活动合并、状态标注、排序、统计。
function buildPromotions(cfg, feed = {}, deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const items = [];
  const verifiedDates = new Map((feed.newModels || []).map((entry) => [entry.provider + '/' + entry.model, entry]));

  // ---- 自动活动：扫描渠道模型促销字段 ----
  for (const provider of cfg.providers || []) {
    if (provider.enabled === false) continue;
    for (const model of provider.models || []) {
      const type = model.promoFree ? 'free' : (model.promoDiscount ? 'discount' : null);
      const status = autoStatus(model, now);
      // 仅保留进行中/已过期待恢复的促销，以及已结束的历史活动（promoEndedAt）
      if (!type && status !== 'ended') continue;
      const release = verifiedDates.get(`${provider.name}/${model.id}`);
      const evidence = model.priceEvidence && typeof model.priceEvidence === 'object' ? model.priceEvidence : null;
      items.push({
        id: `${provider.name}/${model.id}:auto`,
        kind: 'auto',
        type: type || 'other',
        status,
        provider: provider.name,
        displayName: provider.displayName || provider.name,
        model: model.id,
        qualified: `${provider.name}/${model.id}`,
        title: model.promoText || (type === 'free' ? '限时免费' : `限时折扣 ${model.promoDiscount}%`),
        description: null,
        discountPct: model.promoDiscount ?? null,
        priceIn: model.priceIn ?? null,
        priceOut: model.priceOut ?? null,
        priceSource: model.priceSource || null,
        billingMode: model.billingMode || null,
        priceNote: model.priceNote || null,
        sourceURL: evidence?.sourceUrl || (provider.docs && provider.docs.url) || null,
        releasedAt: release?.launchedAt ? release.launchedAt.slice(0, 10) : (model.releasedAt || null),
        releasedAtStatus: release?.dateStatus || model.releasedAtStatus || null,
        promoSince: model.promoSince || null,
        promoEndAt: model.promoEndAt || null,
        promoEndedAt: model.promoEndedAt || null,
        startAt: null,
        endAt: model.promoEndAt || null,
        enabled: true,
        createdAt: model.promoSince || null,
      });
    }
  }

  // ---- 人工活动：config.json promotions 数组 ----
  for (const promo of cfg.promotions || []) {
    if (!promo || typeof promo !== 'object' || !promo.id) continue;
    const status = manualStatus(promo, now);
    if (status === 'disabled') continue;
    items.push({
      id: promo.id,
      kind: 'manual',
      type: MANUAL_TYPES.has(promo.type) ? promo.type : 'other',
      status,
      provider: promo.provider || null,
      displayName: promo.provider || null,
      model: promo.model || null,
      qualified: promo.provider && promo.model ? `${promo.provider}/${promo.model}` : (promo.model || null),
      title: promo.title,
      description: promo.description || null,
      discountPct: promo.discountPct ?? null,
      priceIn: null,
      priceOut: null,
      priceSource: 'manual',
      sourceURL: promo.sourceURL || null,
      releasedAt: null,
      releasedAtStatus: null,
      promoSince: null,
      promoEndAt: null,
      promoEndedAt: null,
      startAt: promo.startAt || null,
      endAt: promo.endAt || null,
      enabled: promo.enabled !== false,
      createdAt: promo.createdAt || null,
    });
  }

  // ---- 排序：进行中在前（即将结束优先）→ 即将开始 → 已过期 → 已结束 ----
  items.sort((a, b) => {
    const rankA = STATUS_RANK[a.status] ?? 9;
    const rankB = STATUS_RANK[b.status] ?? 9;
    if (rankA !== rankB) return rankA - rankB;
    if (a.status === 'active') {
      const endA = a.endAt ? Date.parse(a.endAt) : Infinity;
      const endB = b.endAt ? Date.parse(b.endAt) : Infinity;
      if (endA !== endB) return endA - endB;
      return (b.discountPct ?? 0) - (a.discountPct ?? 0);
    }
    if (a.status === 'upcoming') {
      const startA = a.startAt ? Date.parse(a.startAt) : Infinity;
      const startB = b.startAt ? Date.parse(b.startAt) : Infinity;
      if (startA !== startB) return startA - startB;
    }
    if (a.status === 'ended') {
      const endA = a.endAt ? Date.parse(a.endAt) : 0;
      const endB = b.endAt ? Date.parse(b.endAt) : 0;
      if (endA !== endB) return endB - endA;
    }
    return String(a.qualified || a.title || '').localeCompare(String(b.qualified || b.title || ''));
  });

  const counts = items.reduce((acc, item) => {
    if (item.status === 'active' || item.status === 'expired') {
      acc.activeCount++;
      if (item.kind === 'auto') {
        if (item.type === 'free') acc.freeCount++;
        else if (item.type === 'discount') acc.discountCount++;
      } else {
        acc.manualCount++;
      }
    }
    if (item.status === 'upcoming') acc.upcomingCount++;
    if (item.status === 'expired') acc.expiredCount++;
    if (item.status === 'ended') acc.endedCount++;
    return acc;
  }, { activeCount: 0, upcomingCount: 0, expiredCount: 0, endedCount: 0, freeCount: 0, discountCount: 0, manualCount: 0 });

  return {
    generatedAt: nowIso(now),
    total: items.length,
    ...counts,
    items,
  };
}

module.exports = {
  buildPromotions,
  snapshotPromoStates,
  diffPromoStates,
  normalizeManualPromotion,
  validateManualPromotion,
  MANUAL_TYPES,
};