'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createQuotaStore } = require('./lib/quota');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-breaker-'));
  const statePath = path.join(directory, 'state.json');
  let now = Date.parse('2026-09-25T00:00:00.000Z');
  const store = createQuotaStore(statePath, { now: () => now });
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    store,
    statePath,
    advance: (milliseconds) => { now += milliseconds; },
    now: () => now,
  };
}

test('circuit breaker escalates, probes, and recovers using only a temporary state file', (t) => {
  const { store, statePath, advance, now } = fixture(t);
  store.recordCall('p1', false);
  store.recordCall('p1', false);
  const first = store.checkAutoBan('p1', 2, 10);
  assert.equal(first.level, 1);
  assert.equal(first.until - now(), 10 * 60 * 1000);
  assert.equal(store.getBan('p1').blocked, true);

  advance(11 * 60 * 1000);
  const probe = store.getBan('p1');
  assert.equal(probe.blocked, false);
  assert.equal(probe.probe, true);
  assert.equal(store.getBan('p1').blocked, true);

  store.recordCall('p1', false);
  const second = store.getBan('p1');
  assert.equal(second.level, 2);
  assert.equal(second.until - now(), 20 * 60 * 1000);

  advance(21 * 60 * 1000);
  assert.equal(store.getBan('p1').blocked, false);
  store.recordCall('p1', true);
  assert.equal(store.getBan('p1').blocked, false);
  store.flushNow({ throwOnError: true });
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persisted.bans.p1, undefined);
  assert.equal(persisted.banLevels.p1, undefined);
});

test('circuit breaker caps escalation at level 6 and 360 minutes', (t) => {
  const { store } = fixture(t);
  store.recordCall('p5', false);
  store.recordCall('p5', false);
  let last = null;
  for (let index = 0; index < 10; index += 1) {
    last = store.checkAutoBan('p5', 2, 10);
    if (last) {
      store.recordCall('p5', false);
      store.recordCall('p5', false);
    }
  }
  assert.equal(last.level, 6);
  const cappedMinutes = (last.until - Date.parse('2026-09-25T00:00:00.000Z')) / 60000;
  assert.ok(cappedMinutes <= 360);
  assert.ok(cappedMinutes >= 300);
});

test('a successful call clears the failure streak', (t) => {
  const { store } = fixture(t);
  store.recordCall('p6', false);
  store.recordCall('p6', false);
  store.recordCall('p6', true);
  store.recordCall('p6', false);
  assert.equal(store.checkAutoBan('p6', 2, 10), null);
});
