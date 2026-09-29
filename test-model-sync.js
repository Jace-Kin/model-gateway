'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSyncCoordinator, directoryReleaseDay } = require('./lib/server/sync-coordinator');
const { planModelSync } = require('./lib/modelsync');
const { makeReleaseMeta } = require('./lib/release-date');

function harness(provider, upstream) {
  const cfg = { providers: [structuredClone(provider)], gateway: { modelSyncHours: 6, priceSyncHours: 1 } };
  const notices = [];
  const coordinator = createSyncCoordinator({
    getCfg: () => cfg,
    fetchModels: async () => structuredClone(upstream),
    planModelSync,
    makeReleaseMeta,
    syncPrices: async () => ({ ok: true, updated: 0, priced: 0, ctxFilled: 0, missed: [] }),
    quota: { recordNewModels() {}, recordSync: (_p, _k, result) => ({ error: result.error || null }) },
    notify: { send: (_e, title, body) => notices.push({ title, body }) },
    log() {},
    persistConfig() {},
    rebuildModelIndex() {},
    isExternalDisabled: () => true, // 关闭定时，避免测试里挂真实 interval
  });
  return { cfg, coordinator, notices };
}

const provider = { name: 'openrouter', enabled: true, apiKey: 'test-only', models: [{ id: 'existing/model' }] };
const upstream = {
  models: ['existing/model', 'stealth/new', 'ordinary/new', 'STEALTH/upper', 'stealthy/not-prefix'],
  createdMap: { 'existing/model': 1700000000, 'stealth/new': 1789600000 },
};

test('production sync adds all discovered models with safe defaults', async () => {
  const { cfg, coordinator } = harness(provider, upstream);
  const result = await coordinator.runModelSync(null, 'auto');
  assert.equal(result.results[0].ok, true);
  assert.equal(result.totalAdded, 4);
  const find = (id) => cfg.providers[0].models.find((m) => m.id === id);
  assert.equal(find('stealth/new').tags.length, 1);
  assert.equal(find('STEALTH/upper').tags.length, 1);
  assert.equal(find('ordinary/new').tags.length, 0);
  assert.equal(find('stealthy/not-prefix').tags.length, 0);
  assert.equal(find('ordinary/new').priceSource, 'no-public-price');
});

test('production auto/manual sync return identical additions from the same upstream snapshot', async () => {
  const auto = harness(provider, upstream);
  const manual = harness(provider, upstream);
  const a = await auto.coordinator.runModelSync(null, 'auto');
  const m = await manual.coordinator.runModelSync(null, 'manual');
  const normalize = (harnessObj, result) => ({
    totalAdded: result.totalAdded,
    totalRemoved: result.totalRemoved,
    added: result.results[0].added,
    models: harnessObj.cfg.providers[0].models
      .map((x) => { const { firstSeenAt, ...rest } = x; return rest; })
      .sort((p, q) => p.id.localeCompare(q.id)),
  });
  assert.deepEqual(normalize(auto, a), normalize(manual, m));
});

test('provider without credentials is skipped and never counted as a hard failure', async () => {
  const noKey = { name: 'nokey', enabled: true, models: [{ id: 'a' }] };
  const { coordinator } = harness(noKey, { models: ['a', 'b'], createdMap: {} });
  const result = await coordinator.runModelSync(null, 'manual');
  assert.equal(result.results[0].skipped, true);
  assert.equal(result.totalAdded, 0);
  assert.equal(coordinator.syncHealth.models.status, 'ok', 'skipped-for-missing-key is not a sync failure');
});

test('directoryReleaseDay only trusts OpenRouter created timestamps in a sane range', () => {
  const now = Date.parse('2026-09-26T00:00:00.000Z');
  assert.equal(directoryReleaseDay('openrouter', Math.floor(Date.parse('2026-01-15T00:00:00Z') / 1000), now), '2026-01-15');
  assert.equal(directoryReleaseDay('zenmux', Math.floor(Date.parse('2026-01-15T00:00:00Z') / 1000), now), null);
  assert.equal(directoryReleaseDay('openrouter', 1700000000, now), '2023-11-14');
  assert.equal(directoryReleaseDay('openrouter', 0, now), null);
  assert.equal(directoryReleaseDay('openrouter', Math.floor(Date.parse('2027-01-01T00:00:00Z') / 1000), now), null, 'future created rejected');
});

// ---- 路由组失效引用审计 ----
// 背景：模型被上游下架后，路由组引用它会静默缩水（4 个模型悄悄变 3 个），
// 管理台上看不出异常，因此同步后需显式点名告警。
function groupHarness(providers, routeGroups) {
  const cfg = {
    providers: structuredClone(providers),
    routeGroups: structuredClone(routeGroups),
    gateway: { modelSyncHours: 6, priceSyncHours: 1 },
  };
  const notices = [];
  const coordinator = createSyncCoordinator({
    getCfg: () => cfg,
    fetchModels: async () => ({ models: [] }),
    planModelSync,
    makeReleaseMeta,
    syncPrices: async () => ({ ok: true }),
    quota: { recordNewModels() {}, recordSync: () => ({ error: null }) },
    notify: { send: (_e, title, body) => notices.push({ title, body }) },
    log() {},
    persistConfig() {},
    rebuildModelIndex() {},
    isExternalDisabled: () => true,
  });
  return { cfg, coordinator, notices };
}

const groupProviders = [
  { name: 'zenmux', enabled: true, apiKey: 'test-only', models: [{ id: 'z-ai/glm-5.3-flash' }] },
  { name: 'bai', enabled: true, apiKey: 'test-only', models: [{ id: 'glm-5.3-flash' }] },
  { name: 'off', enabled: false, apiKey: 'test-only', models: [{ id: 'hidden' }] },
];

test('route group audit reports models missing from enabled providers', () => {
  const { coordinator } = groupHarness(groupProviders, [
    { id: 'rg-1', name: 'glm', models: ['bai/glm-5.3-flash', 'zenmux/z-ai/glm-5.3-flash'], active: true },
  ]);
  const report = coordinator.auditRouteGroups();
  assert.equal(report.length, 1);
  assert.deepEqual(report[0].missing, []);
  assert.equal(report[0].resolved, 2);
  assert.equal(report[0].total, 2);
});

test('route group audit flags models delisted upstream and disabled providers', () => {
  const { coordinator, notices } = groupHarness(groupProviders, [
    {
      id: 'rg-2', name: 'glm', active: true,
      // zai/gone 已被上游下架，off/hidden 所在渠道被禁用
      models: ['bai/glm-5.3-flash', 'zai/gone', 'off/hidden'],
    },
  ]);
  const report = coordinator.auditRouteGroups();
  assert.deepEqual([...report[0].missing].sort(), ['off/hidden', 'zai/gone']);
  assert.equal(report[0].resolved, 1);
  assert.equal(notices.length, 1, '应发出路由组失效告警');
  assert.match(notices[0].title, /路由组引用失效/);
});

test('route group audit treats empty and omitted model lists as intact', () => {
  const { coordinator, notices } = groupHarness(groupProviders, [
    { id: 'rg-3', name: 'empty', models: [] },
    { id: 'rg-4', name: 'omitted' },
  ]);
  const report = coordinator.auditRouteGroups();
  assert.equal(report.length, 2);
  assert.equal(report.every((r) => r.missing.length === 0), true);
  assert.equal(notices.length, 0, '空组不告警');
});

test('route group audit result is cached and re-readable', () => {
  const { cfg, coordinator } = groupHarness(groupProviders, [
    { id: 'rg-5', name: 'glm', models: ['bai/glm-5.3-flash'] },
  ]);
  assert.equal(coordinator.getRouteGroupAudit().length, 0, '同步前应为空');
  coordinator.auditRouteGroups();
  assert.equal(coordinator.getRouteGroupAudit().length, 1, '审计后应可读回');
  // 配置变更后重新审计应反映新状态
  cfg.routeGroups[0].models.push('zai/gone');
  assert.equal(coordinator.auditRouteGroups()[0].missing.length, 1);
});
