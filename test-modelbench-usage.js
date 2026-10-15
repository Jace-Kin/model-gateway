'use strict';
// 路由能力分档与官方额度探测的单元测试（补 modelbench / usage 覆盖率缺口）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { modelTierSmart, reorderGroupByCapability } = require('./lib/modelbench');
const { probeStatic, isExhausted, isModelExhausted } = require('./lib/usage');

// ===================== modelbench：启发式分档 =====================

test('modelTierSmart heuristic tiers known name patterns', () => {
  // 使用不会命中真实 arena 榜的假 ID，确保走启发式
  assert.equal(modelTierSmart({ id: 'no-such-vendor/xyz-flash' }).tier, 'lite');
  assert.equal(modelTierSmart({ id: 'no-such-vendor/agent-lite' }).tier, 'lite');
  assert.equal(modelTierSmart({ id: 'no-such-vendor/model-pro', priceIn: 2 }).tier, 'deep');
  assert.equal(modelTierSmart({ id: 'no-such-vendor/model-ultra' }).tier, 'deep');
  assert.equal(modelTierSmart({ id: 'no-such-vendor/plain-model' }).tier, 'std');
  // 未命中时来源必须是 estimated
  assert.equal(modelTierSmart({ id: 'no-such-vendor/plain-model' }).source, 'estimated');
  // 命中 arena 榜单时来源是 arena（真实 snapshot 里大概率有 glm-5.2 或同类）
  const hit = modelTierSmart({ id: 'glm-5.2' });
  if (hit.source === 'arena') {
    assert.ok(hit.rank > 0);
    assert.ok(['deep', 'std', 'lite'].includes(hit.tier));
  }
});

// ===================== modelbench：smart 重排 =====================

function entriesFor(...ids) {
  return ids.map((id) => ({ qualifiedId: id, model: { id } }));
}

// 注入 tierFn 以便不依赖真实榜单
const tierFn = (model) => {
  const map = {
    'pro/deep1': { tier: 'deep', source: 'estimated', rank: 10 },
    'pro/deep2': { tier: 'deep', source: 'estimated', rank: 5 },
    'pro/lite1': { tier: 'lite', source: 'estimated' },
    'pro/std1': { tier: 'std', source: 'estimated' },
  };
  return map[model.id] || { tier: 'std', source: 'estimated' };
};

test('reorderGroupByCapability puts deep first on hard, preserving order within tier', () => {
  const out = reorderGroupByCapability(entriesFor('pro/lite1', 'pro/std1', 'pro/deep2', 'pro/deep1'), 'hard', tierFn);
  // deep 在最前，且 deep 内部按 rank 升序（能力强 = rank 小 = 链头）
  assert.deepEqual(out.map((e) => e.qualifiedId), ['pro/deep2', 'pro/deep1', 'pro/std1', 'pro/lite1']);
});

test('reorderGroupByCapability puts lite first on simple (cheapest head)', () => {
  const out = reorderGroupByCapability(entriesFor('pro/deep1', 'pro/std1', 'pro/lite1'), 'simple', tierFn);
  assert.equal(out[0].qualifiedId, 'pro/lite1');
  // 其余按档位 order（deep=0 在 std=1 前）
  assert.equal(out[1].qualifiedId, 'pro/deep1');
  assert.equal(out[2].qualifiedId, 'pro/std1');
});

test('reorderGroupByCapability returns a new array and does not mutate input', () => {
  const input = entriesFor('pro/std1', 'pro/deep1');
  const before = JSON.stringify(input);
  const out = reorderGroupByCapability(input, 'std', tierFn);
  assert.notEqual(out, input);
  assert.equal(JSON.stringify(input), before);
});

// ===================== usage：静态额度探测 =====================

test('probeStatic uses official static limits with local counters', async () => {
  const r = await probeStatic({ name: 'google' }, { calls: 3, models: { 'gemini-2.5-pro': { calls: 2 } } });
  assert.equal(r.kind, 'requests');
  assert.equal(r.source, 'static');
  assert.equal(r.perModel['gemini-2.5-pro'], 100);
  assert.equal(r.perModelUsed['gemini-2.5-pro'].calls, 2);
  assert.equal(r.usedToday, 3);
  // 无静态限额的供应商 → null
  assert.equal(await probeStatic({ name: 'unknown-vendor' }, null), null);
  // modelscope 有静态说明条目（魔粒体系），返回 static 对象且 note 含魔粒，不误标通用 free
  const ms = await probeStatic({ name: 'modelscope' }, null);
  assert.equal(ms.source, 'static');
  assert.match(ms.note, /魔粒/);
});

// ===================== usage：额度耗尽边界 =====================

test('isExhausted boundary: exactly 15 minutes is still fresh, beyond is stale', () => {
  const realNow = Date.now;
  const fixedNow = 1_700_000_000_000;
  Date.now = () => fixedNow;
  try {
    // 恰好 15 分钟：仍在新鲜窗口内，额度 0 → 判定耗尽
    assert.equal(isExhausted({ ok: true, kind: 'credits', remaining: 0, checkedAt: fixedNow - 15 * 60000 }), true);
    // 超过 15 分钟：结果已过期，不再判定耗尽
    assert.equal(isExhausted({ ok: true, kind: 'credits', remaining: 0, checkedAt: fixedNow - 15 * 60000 - 1 }), false);
  } finally {
    Date.now = realNow;
  }
});

test('isModelExhausted covers perModel requests cap and non-free exemption', () => {
  const now = Date.now();
  const credits = { ok: true, kind: 'credits', dailyCap: 50, usedToday: 50, checkedAt: now };
  assert.equal(isModelExhausted(credits, 'x', true), true);
  assert.equal(isModelExhausted(credits, 'x', false), false, 'paid model not blocked by free daily cap');
  const perModel = { ok: true, kind: 'requests', perModel: { 'a': 10 }, perModelUsed: { 'a': { calls: 10 }, 'b': { calls: 10 } }, checkedAt: now };
  assert.equal(isModelExhausted(perModel, 'a', false), true);
  assert.equal(isModelExhausted(perModel, 'b', false), false, 'model not in perModel table is not blocked');
});