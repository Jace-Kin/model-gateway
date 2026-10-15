'use strict';
// 供应商模型表单保存时的字段回补语义（此前只有手测、无单元测试的隐藏业务规则）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeProviderModels, SYNC_OWNED_MODEL_FIELDS } = require('./lib/server/admin-projections');

test('form save backfills sync-owned fields the model form does not submit', () => {
  const existing = [{ id: 'm1', priceSource: 'doc', releasedAt: '2026-09-11', releasedAtStatus: 'verified', promoFree: true, promoText: '限时免费' }];
  // 表单只提交 id 和基本字段（价格/日期/promo 全空缺）
  const incoming = [{ id: 'm1', type: 'chat' }];
  const [merged] = mergeProviderModels(incoming, existing);
  assert.equal(merged.priceSource, 'doc');
  assert.equal(merged.releasedAt, '2026-09-11');
  assert.equal(merged.releasedAtStatus, 'verified');
  assert.equal(merged.promoFree, true);
  assert.equal(merged.promoText, '限时免费');
});

test('explicitly submitted fields win over backfill (undefined-only backfill)', () => {
  const existing = [{ id: 'm1', priceSource: 'doc', releasedAt: '2026-09-11', promoFree: true }];
  // 表单明确清了促销（false）和日期（null）→ 不应被回补
  const incoming = [{ id: 'm1', promoFree: false, releasedAt: null }];
  const [merged] = mergeProviderModels(incoming, existing);
  assert.equal(merged.promoFree, false, 'explicit false must not be overwritten');
  assert.equal(merged.releasedAt, null, 'explicit null must not be overwritten');
});

test('price backfill is a narrow legacy path: only when previous entry has price but no priceSource', () => {
  // 与原实现一致的边界：字段回补循环会先拷入 priceSource，因此价格回补只在
  // prev 有价格却没有 priceSource 时才触发。常规带 priceSource 的条目不会被回填价格。
  const noSource = [{ id: 'm1', priceIn: 1.25, priceOut: 5 }];
  const [backfilled] = mergeProviderModels([{ id: 'm1', priceIn: null, priceOut: null }], noSource);
  assert.equal(backfilled.priceIn, 1.25);
  assert.equal(backfilled.priceOut, 5);

  // 常规 doc 条目：priceSource 会被回填，因此价格保持表单提交值（此处为空）
  const docSource = [{ id: 'm1', priceIn: 1.25, priceOut: 5, priceSource: 'doc' }];
  const [notBackfilled] = mergeProviderModels([{ id: 'm1', priceIn: null, priceOut: null }], docSource);
  assert.equal(notBackfilled.priceIn, null);
  assert.equal(notBackfilled.priceSource, 'doc');
});

test('auto-priced entries are not backfilled (their price is re-derived each sync)', () => {
  const existing = [{ id: 'm1', priceIn: 0.5, priceOut: 1, priceSource: 'auto' }];
  const [merged] = mergeProviderModels([{ id: 'm1' }], existing);
  assert.equal(merged.priceIn, undefined);
  assert.equal(merged.priceOut, undefined);
});

test('new models (no previous entry) pass through and previous models are not mutated', () => {
  const existing = [{ id: 'old', priceSource: 'doc' }];
  const before = JSON.stringify(existing);
  const merged = mergeProviderModels([{ id: 'brand-new' }, { id: 'old', type: 'chat' }], existing);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0], { id: 'brand-new' });
  assert.equal(merged[1].priceSource, 'doc');
  assert.equal(JSON.stringify(existing), before, 'existing models must not be mutated');
});

test('missing incoming models falls back to existing list', () => {
  const existing = [{ id: 'm1', priceSource: 'doc' }];
  const merged = mergeProviderModels(undefined, existing);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].priceSource, 'doc');
  assert.ok(SYNC_OWNED_MODEL_FIELDS.includes('priceSource'));
});

test('buildCostReport aggregates USD, honors snapshot prices and marks unpriced calls', () => {
  const { buildCostReport } = require('./lib/server/admin-projections');
  const allDays = {
    '2026-09-25': {
      openrouter: { models: { 'o/a': { calls: 2, tokensIn: 1_000_000, tokensOut: 500_000, usd: 3 } } },
      vendor: { models: { x: { calls: 1, tokensIn: 1_000_000, tokensOut: 1_000_000 }, noentry: { calls: 5, tokensIn: 10, tokensOut: 10 } } },
      sub: { models: { 's/paid': { calls: 1, tokensIn: 1_000_000, tokensOut: 0 } } },
    },
  };
  const cfg = {
    providers: [
      { name: 'openrouter', models: [{ id: 'a' }], tier: 'paid' },
      { name: 'vendor', models: [{ id: 'x', priceIn: 2, priceOut: 4 }], tier: 'paid' },
      { name: 'sub', models: [{ id: 'paid' }], tier: 'subscription' },
    ],
  };
  const modelIndex = { byQualified: new Map() };
  for (const p of cfg.providers) for (const m of p.models) {
    modelIndex.byQualified.set(p.name + '/' + m.id, { model: m, free: m.id === 'free' });
  }
  const calcCostUsd = (entry, tin, tout) => (tin / 1e6) * entry.model.priceIn + (tout / 1e6) * entry.model.priceOut;
  const report = buildCostReport(allDays, cfg, modelIndex, calcCostUsd);
  // snapshot usd 优先
  assert.equal(report.byProvider.openrouter.usd, 3);
  // entry 命中 → 用 calcCostUsd
  assert.equal(report.byProvider.vendor.usd, 2 + 4); // 1M in @2 + 1M out @4
  // 无 entry → 无法计价，计数到 unpriced
  assert.equal(report.byProvider.vendor.unpriced, 5);
  // subscription 不计 paid
  assert.equal(report.totalUsd, 3 + 6);
  assert.equal(report.paidUsd, 3 + 6); // sub 不计入 paid
});

test('buildProvidersState projects channels with masks, quotas and daily counters', () => {
  const { buildProvidersState } = require('./lib/server/admin-projections');
  const cfg = {
    providers: [
      { name: 'openrouter', apiKey: 'sk-test-live-abcdef', type: 'apikey', enabled: true, weight: 2, models: [{ id: 'a', vision: true }] },
      { name: 'oauth1', type: 'oauth', oauth: { expiresAt: 12345 }, enabled: true, weight: 1, models: [] },
    ],
  };
  const summary = { day: { openrouter: { calls: 7, errors: 1, freeCalls: 2 } } };
  const out = buildProvidersState(cfg, summary, {
    maskKey: (k) => 'MASKED:' + k,
    isFreeModel: (m) => m.id === 'a',
    getOfficialQuota: () => ({ result: { ok: true }, ts: 5 }),
    getCooldown: () => 999,
    getBan: () => ({ blocked: true, reason: 'x' }),
    now: () => 1000,
  });
  assert.equal(out[0].apiKeyMasked, 'MASKED:sk-test-live-abcdef');
  assert.equal(out[0].models[0].free, true);
  assert.equal(out[0].officialQuota.ageMs, 995);
  assert.equal(out[0].cooldownUntil, 999);
  assert.equal(out[0].ban.reason, 'x');
  assert.equal(out[0].todayCalls, 7);
  assert.equal(out[0].todayFreeCalls, 2);
  assert.equal(out[1].oauthExpiry, 12345);
  assert.equal(out[1].apiKeyMasked, 'OAuth');
});
