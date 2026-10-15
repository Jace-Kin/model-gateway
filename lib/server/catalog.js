'use strict';
// /admin/api/catalog 的纯投影：把渠道模型 + 上新快照转成模型库条目。
// 从 server.js 抽出，便于直接单元测试（不再依赖源码切片）。
// deps: { isFreeModel, modelTierSmart, now }

const TRUSTED_DATE_STATUSES = new Set(['verified', 'user-specified']);

function buildCatalog(cfg, feed, deps = {}) {
  const {
    isFreeModel = () => false,
    modelTierSmart = () => ({ tier: 'std', source: 'unknown', rank: null }),
    now = () => Date.now(),
  } = deps;
  const verifiedDates = new Map((feed.newModels || []).map((e) => [e.provider + '/' + e.model, e]));
  const plainOwners = {}; // 裸 id → [provider, ...]（同名模型归属标注）
  for (const p of cfg.providers) {
    if (!p.enabled) continue;
    for (const m of p.models || []) (plainOwners[m.id] = plainOwners[m.id] || []).push(p.name);
  }
  const items = [];
  for (const p of cfg.providers) {
    for (const m of p.models || []) {
      const bench = modelTierSmart(m);
      const release = verifiedDates.get(`${p.name}/${m.id}`);
      const releaseMeta = release?.launchedAt ? {
        releasedAt: release.launchedAt.slice(0, 10),
        releasedAtStatus: release.dateStatus || 'verified',
        releasedAtSource: release.dateBasis || 'supplier_publish_time',
        releasedAtURL: release.sourceURL || null,
        datePrecision: release.datePrecision || 'day',
        dateNote: release.dateNote || null,
      } : null;
      const localMeta = TRUSTED_DATE_STATUSES.has(m.releasedAtStatus) && m.releasedAt
        ? {
            releasedAt: m.releasedAt,
            releasedAtStatus: m.releasedAtStatus,
            releasedAtSource: m.releasedAtSource || null,
            releasedAtURL: m.releasedAtURL || null,
            datePrecision: m.datePrecision || null,
            dateNote: m.dateNote || null,
          }
        : null;
      const meta = releaseMeta || localMeta;
      items.push({
        provider: p.name,
        displayName: p.displayName || p.name,
        id: m.id,
        plain: plainOwners[m.id]?.length > 1 ? m.id : (plainOwners[m.id]?.[0] === p.name ? m.id : null),
        qualified: `${p.name}/${m.id}`,
        type: m.type || 'chat',
        free: isFreeModel(m),
        freeTier: m.priceSource === 'ms-free-tier',
        vision: !!m.vision,
        context: m.context || null,
        output: m.output || null,
        tags: m.tags || [],
        priceIn: m.priceIn ?? null,
        priceOut: m.priceOut ?? null,
        priceSource: m.priceSource || null,
        billingMode: m.billingMode || null,
        priceNote: m.priceNote || null,
        promoFree: !!m.promoFree,
        promoDiscount: m.promoDiscount ?? null,
        promoText: m.promoText || null,
        releasedAt: meta?.releasedAt || null,
        releasedAtStatus: meta?.releasedAtStatus || (m.releasedAt ? 'unknown' : null),
        releasedAtSource: meta?.releasedAtSource || (m.releasedAt ? 'legacy-unverified' : null),
        releasedAtURL: meta?.releasedAtURL || null,
        datePrecision: meta?.datePrecision || null,
        dateNote: meta?.dateNote || null,
        unverifiedReleasedAt: m.unverifiedReleasedAt || null,
        staleSince: m.staleSince || null,
        missingSyncs: Number.isInteger(m.missingSyncs) ? m.missingSyncs : 0,
        launchVerified: !!meta,
        launchSource: meta?.releasedAtURL || release?.sourceURL || null,
        launchDateBasis: meta?.releasedAtSource || null,
        benchRank: bench.source === 'arena' ? bench.rank : null,
        benchTier: bench.tier,
        benchSource: bench.source,
      });
    }
  }
  // 只按已核实/用户指定日期全局排序；未核实和无日期统一排到末尾。
  const releaseTime = (value) => (value ? Date.parse(value) : NaN);
  items.sort((a, b) => {
    const av = Number.isFinite(releaseTime(a.releasedAt)) ? releaseTime(a.releasedAt) : -Infinity;
    const bv = Number.isFinite(releaseTime(b.releasedAt)) ? releaseTime(b.releasedAt) : -Infinity;
    return (bv - av) || a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
  });
  const weekAgo = now() - 7 * 86400000;
  const newSet = new Set((feed.newModels || []).filter((e) => e.ts >= weekAgo).map((e) => e.provider + '/' + e.model));
  for (const it of items) it.isNew = newSet.has(it.provider + '/' + it.id);
  const dateAudit = {
    total: items.length,
    verified: items.filter((item) => item.releasedAtStatus === 'verified').length,
    userSpecified: items.filter((item) => item.releasedAtStatus === 'user-specified').length,
    unknown: items.filter((item) => !item.releasedAt && (item.releasedAtStatus === 'unknown' || item.unverifiedReleasedAt)).length,
    noDate: items.filter((item) => !item.releasedAt && !item.unverifiedReleasedAt).length,
    legacyIsolated: items.filter((item) => item.unverifiedReleasedAt).length,
  };
  return { total: items.length, dateAudit, items };
}

module.exports = { buildCatalog, TRUSTED_DATE_STATUSES };
