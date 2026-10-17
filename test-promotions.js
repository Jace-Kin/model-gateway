'use strict';
// 活动中心（promotions）纯函数测试：聚合投影、生命周期、人工活动规范化、促销变化检测。
// 全部离线，无网络依赖。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildPromotions,
  snapshotPromoStates,
  diffPromoStates,
  normalizeManualPromotion,
  validateManualPromotion,
} = require('./lib/server/promotions');
const { parsePromoEndDate } = require('./lib/docsprice');

const NOW = Date.parse('2026-10-16T12:00:00Z');

function provider(name, models) {
  return { name, displayName: name, enabled: true, models };
}

function cfgWith(providers, promotions = []) {
  return { schemaVersion: 1, gateway: {}, providers, promotions };
}

test('buildPromotions aggregates auto free and discount items with status', () => {
  const cfg = cfgWith([
    provider('p1', [
      { id: 'm-free', promoFree: true, promoText: '限时免费', priceIn: 0, priceOut: 0, priceSource: 'promo', promoSince: '2026-10-01T00:00:00Z' },
      { id: 'm-disc', promoDiscount: 50, promoText: '限时折扣 50%', priceIn: 1, priceOut: 2, priceSource: 'promo', promoSince: '2026-10-01T00:00:00Z' },
      { id: 'm-normal', priceIn: 5, priceOut: 10, priceSource: 'doc' },
    ]),
  ]);
  const r = buildPromotions(cfg, { newModels: [] }, { now: () => NOW });
  assert.equal(r.total, 2);
  const free = r.items.find((i) => i.model === 'm-free');
  const disc = r.items.find((i) => i.model === 'm-disc');
  assert.equal(free.type, 'free');
  assert.equal(free.status, 'active');
  assert.equal(free.kind, 'auto');
  assert.equal(free.qualified, 'p1/m-free');
  assert.equal(disc.type, 'discount');
  assert.equal(disc.discountPct, 50);
  assert.equal(disc.status, 'active');
  assert.equal(r.freeCount, 1);
  assert.equal(r.discountCount, 1);
  assert.equal(r.activeCount, 2);
});

test('buildPromotions excludes disabled providers', () => {
  const cfg = cfgWith([
    { name: 'p1', displayName: 'p1', enabled: false, models: [{ id: 'm', promoFree: true, priceIn: 0, priceOut: 0, priceSource: 'promo' }] },
  ]);
  const r = buildPromotions(cfg, {}, { now: () => NOW });
  assert.equal(r.total, 0);
});

test('buildPromotions marks expired when endAt passed', () => {
  const cfg = cfgWith([
    provider('p1', [
      { id: 'm', promoFree: true, promoText: '限时免费', priceIn: 0, priceOut: 0, priceSource: 'promo', promoEndAt: '2026-10-01T23:59:59.999Z' },
    ]),
  ]);
  const r = buildPromotions(cfg, {}, { now: () => NOW });
  assert.equal(r.items[0].status, 'expired');
});

test('buildPromotions marks ended when promo removed but promoEndedAt recorded', () => {
  const cfg = cfgWith([
    provider('p1', [
      { id: 'm', priceIn: 5, priceOut: 10, priceSource: 'doc', promoSince: '2026-09-01T00:00:00Z', promoEndedAt: '2026-10-01T00:00:00Z' },
    ]),
  ]);
  const r = buildPromotions(cfg, {}, { now: () => NOW });
  assert.equal(r.total, 1);
  assert.equal(r.items[0].status, 'ended');
  assert.equal(r.endedCount, 1);
});

test('buildPromotions excludes non-promo models', () => {
  const cfg = cfgWith([provider('p1', [{ id: 'm', priceIn: 1, priceOut: 2, priceSource: 'doc' }])]);
  const r = buildPromotions(cfg, {}, { now: () => NOW });
  assert.equal(r.total, 0);
});

test('buildPromotions includes manual promotions and filters disabled', () => {
  const cfg = cfgWith([provider('p1', [{ id: 'm', priceIn: 1, priceOut: 2, priceSource: 'doc' }])], [
    { id: 'promo-1', title: '新用户赠送', type: 'coupon', enabled: true, startAt: '2026-10-01T00:00:00Z', endAt: '2026-11-01T00:00:00Z' },
    { id: 'promo-2', title: '已停用', type: 'other', enabled: false },
  ]);
  const r = buildPromotions(cfg, {}, { now: () => NOW });
  assert.equal(r.manualCount, 1);
  const manual = r.items.find((i) => i.id === 'promo-1');
  assert.equal(manual.kind, 'manual');
  assert.equal(manual.status, 'active');
  assert.equal(r.total, 1);
});

test('buildPromotions sorts active by endAt ascending and upcoming before ended', () => {
  const cfg = cfgWith([provider('p1', [
    { id: 'a', promoFree: true, priceIn: 0, priceOut: 0, priceSource: 'promo', promoEndAt: '2026-12-01T00:00:00Z' },
    { id: 'b', promoFree: true, priceIn: 0, priceOut: 0, priceSource: 'promo', promoEndAt: '2026-11-01T00:00:00Z' },
  ])], [
    { id: 'up', title: '即将开始', type: 'coupon', enabled: true, startAt: '2026-12-01T00:00:00Z', endAt: '2027-01-01T00:00:00Z' },
  ]);
  const r = buildPromotions(cfg, {}, { now: () => NOW });
  assert.equal(r.items[0].model, 'b'); // 即将结束在前
  assert.equal(r.items[1].model, 'a');
  assert.equal(r.items[2].id, 'up');
});

test('normalizeManualPromotion cleans fields', () => {
  const p = normalizeManualPromotion({ title: '  x  ', type: 'bogus', provider: ' p1 ', model: ' p1/m ', discountPct: '30', sourceURL: 'javascript:alert(1)', enabled: true }, NOW);
  assert.equal(p.title, 'x');
  assert.equal(p.type, 'other');
  assert.equal(p.provider, 'p1');
  assert.equal(p.discountPct, 30);
  assert.equal(p.sourceURL, null);
  assert.equal(p.createdAt, '2026-10-16T12:00:00.000Z');
});

test('validateManualPromotion rejects bad time range and requires title', () => {
  assert.ok(validateManualPromotion({}).length);
  assert.ok(validateManualPromotion({ title: 'x', startAt: '2026-12-01T00:00:00Z', endAt: '2026-11-01T00:00:00Z' }).length);
  assert.deepEqual(validateManualPromotion({ title: 'ok', startAt: '2026-10-01T00:00:00Z', endAt: '2026-11-01T00:00:00Z' }), []);
});

test('snapshotPromoStates and diffPromoStates detect started/ended', () => {
  const cfg = cfgWith([provider('p1', [
    { id: 'm', promoFree: true, promoText: '限时免费', priceIn: 0, priceOut: 0, priceSource: 'promo' },
  ])]);
  const before = snapshotPromoStates(cfg);
  // 促销结束 → 无促销（记录 promoEndedAt）
  cfg.providers[0].models[0] = { id: 'm', priceIn: 1, priceOut: 2, priceSource: 'doc', promoEndedAt: '2026-10-15T00:00:00Z' };
  let diff = diffPromoStates(cfg, before, NOW);
  assert.equal(diff.started.length, 0);
  assert.equal(diff.ended.length, 1);
  assert.equal(diff.ended[0].qualified, 'p1/m');
  // 反向：新促销开始
  const before2 = snapshotPromoStates(cfg);
  cfg.providers[0].models[0] = { id: 'm', promoDiscount: 50, promoText: '限时折扣', priceIn: 0.5, priceOut: 1, priceSource: 'promo' };
  diff = diffPromoStates(cfg, before2, NOW);
  assert.equal(diff.started.length, 1);
  assert.equal(diff.started[0].type, 'discount');
  assert.equal(diff.ended.length, 0);
});

test('parsePromoEndDate parses "December 31, 2026" to UTC end-of-day', () => {
  const iso = parsePromoEndDate('December 31, 2026');
  assert.equal(iso, '2026-12-31T23:59:59.999Z');
  assert.equal(parsePromoEndDate('bogus'), null);
  assert.equal(parsePromoEndDate('January 1, 2027'), '2027-01-01T23:59:59.999Z');
});

test('buildPromotions carries billingMode/priceNote for unpriced promo models', () => {
  const cfg = cfgWith([provider('bai', [
    { id: 'deepseek-v4.1-flash', promoDiscount: 60, promoText: '限时折扣 60%', priceSource: 'promo', billingMode: 'no-public-price', priceNote: '官方未公开 API 定价' },
  ])]);
  const r = buildPromotions(cfg, {}, { now: () => NOW });
  assert.equal(r.total, 1);
  const item = r.items[0];
  assert.equal(item.type, 'discount');
  assert.equal(item.priceIn, null);
  assert.equal(item.priceOut, null);
  assert.equal(item.billingMode, 'no-public-price');
  assert.equal(item.priceNote, '官方未公开 API 定价');
});