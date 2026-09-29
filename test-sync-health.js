'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createSyncHealth,
  gradeModelSync,
  syncIntervalMs,
  nextDueAt,
  removedCount,
  addedCount,
} = require('./lib/server/sync-health');
const { evaluateAlerts } = require('./lib/server/runtime-snapshot');

test('sync health entry exposes status and next-due fields', () => {
  const health = createSyncHealth();
  for (const kind of ['models', 'prices']) {
    assert.equal(health[kind].running, false);
    assert.equal(health[kind].status, 'idle');
    assert.equal(health[kind].lastAttemptAt, null);
    assert.equal(health[kind].nextDueAt, null);
  }
});

test('model sync grades skips-for-missing-key as ok, partial as degraded, total as error', () => {
  assert.deepEqual(gradeModelSync([]), { status: 'ok', lastError: null });
  assert.deepEqual(gradeModelSync([{ ok: true }, { ok: false, skipped: true, error: '未配置 Key' }]), {
    status: 'ok', lastError: null,
  });
  assert.deepEqual(gradeModelSync([{ ok: true }, { ok: false, error: 'boom' }]), {
    status: 'degraded', lastError: '部分渠道同步失败',
  });
  assert.deepEqual(gradeModelSync([{ ok: false, error: 'a' }, { ok: false, error: 'b' }]), {
    status: 'error', lastError: '全部渠道同步失败',
  });
});

test('removed/added counts stay numeric for both legacy numbers and arrays', () => {
  assert.equal(removedCount({ removed: [] }), 0);
  assert.equal(removedCount({ removed: ['a', 'b'] }), 2);
  assert.equal(removedCount({ removed: 3 }), 3);
  assert.equal(removedCount({ removed: 'x' }), 0);
  assert.equal(removedCount(null), 0);
  assert.equal(addedCount({ added: ['x'] }), 1);
  assert.equal(addedCount({ added: 4 }), 4);
  const results = [{ added: ['a'], removed: [] }, { added: [], removed: ['x'] }];
  const totalAdded = results.reduce((s, r) => s + addedCount(r), 0);
  const totalRemoved = results.reduce((s, r) => s + removedCount(r), 0);
  assert.equal(totalAdded, 1);
  assert.equal(totalRemoved, 1);
  assert.equal(typeof totalRemoved, 'number');
});

test('sync interval and next-due derive from gateway hours with safe fallbacks', () => {
  const cfg = { gateway: { modelSyncHours: 2, priceSyncHours: 0.5 } };
  assert.equal(syncIntervalMs(cfg, 'models'), 2 * 3600 * 1000);
  assert.equal(syncIntervalMs(cfg, 'prices'), 0.5 * 3600 * 1000);
  assert.equal(syncIntervalMs({ gateway: {} }, 'models'), 6 * 3600 * 1000);
  assert.equal(syncIntervalMs({ gateway: {} }, 'prices'), 3600 * 1000);
  const now = Date.parse('2026-09-25T00:00:00.000Z');
  assert.equal(nextDueAt(cfg, 'models', now), '2026-09-25T02:00:00.000Z');
  assert.equal(nextDueAt(cfg, 'prices', now), '2026-09-25T00:30:00.000Z');
});

test('alerts flag enabled providers without credentials and quota errors', () => {
  const now = Date.parse('2026-09-25T00:00:00.000Z');
  const providerAlert = (providers) => evaluateAlerts({ provider: providers }, { now }).find((a) => a.type === 'provider');
  const missing = providerAlert([{ provider: 'nvidia', enabled: true, hasCredentials: false, status: 'no_credentials' }]);
  assert.ok(missing, 'no-credentials provider should raise an alert');
  assert.equal(missing.severity, 'warning');
  assert.equal(missing.details.noCredentials, 1);
  const quotaErr = providerAlert([{ provider: 'zai', enabled: true, hasCredentials: true, status: 'quota_error' }]);
  assert.ok(quotaErr, 'quota error should raise an alert');
  assert.equal(quotaErr.details.failed, 1);
  assert.equal(providerAlert([{ provider: 'ok', enabled: true, hasCredentials: true, status: 'ok' }]), undefined);
});

test('alerts raise a critical crash-loop alert when the watchdog is restarting the child', () => {
  const now = Date.parse('2026-09-25T00:00:00.000Z');
  const loop = evaluateAlerts({ watchdog: { crashLoop: true, recentRestarts: 5, totalRestarts: 9 } }, { now });
  const loopAlert = loop.find((a) => a.type === 'watchdog');
  assert.ok(loopAlert, 'crash loop should raise an alert');
  assert.equal(loopAlert.severity, 'critical');
  assert.equal(loopAlert.details.recentRestarts, 5);
  // 即便 crashLoop 标记缺失，只要窗口内重启数达阈值也应告警
  const byCount = evaluateAlerts({ watchdog: { recentRestarts: 3 } }, { now }).find((a) => a.type === 'watchdog');
  assert.ok(byCount, 'restart threshold should raise an alert even without the flag');
  assert.equal(evaluateAlerts({ watchdog: { recentRestarts: 1, stable: true } }, { now }).find((a) => a.type === 'watchdog'), undefined);
});

test('alerts treat degraded sync as warning and failed sync as critical', () => {
  const now = Date.parse('2026-09-25T00:00:00.000Z');
  const degraded = evaluateAlerts({ sync: { models: { status: 'degraded', lastAttemptAt: now } } }, { now });
  const syncAlert = degraded.find((a) => a.type === 'sync');
  assert.ok(syncAlert, 'degraded sync should raise an alert');
  assert.equal(syncAlert.severity, 'warning');
  assert.equal(syncAlert.details.degraded, 1);

  const failed = evaluateAlerts({ sync: { prices: { status: 'error', lastAttemptAt: now } } }, { now });
  const failedAlert = failed.find((a) => a.type === 'sync');
  assert.equal(failedAlert.severity, 'critical');
  assert.equal(failedAlert.details.failed, 1);

  const healthy = evaluateAlerts({ sync: { models: { status: 'ok', lastAttemptAt: now }, prices: { status: 'ok', lastAttemptAt: now } } }, { now });
  assert.equal(healthy.find((a) => a.type === 'sync'), undefined);
});
