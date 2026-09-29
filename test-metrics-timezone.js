'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMetricsStore } = require('./lib/metrics');
const { getDateKey, isValidDateKey, isValidIanaTimeZone } = require('./lib/time');

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-metrics-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('IANA date keys reject impossible dates and fixed offsets are not IANA zones', () => {
  assert.equal(isValidDateKey('2026-09-25'), true);
  assert.equal(isValidDateKey('2026-02-30'), false);
  assert.equal(isValidIanaTimeZone('Asia/Shanghai'), true);
  assert.equal(isValidIanaTimeZone('+08:00'), false);
  assert.equal(getDateKey('2026-01-01T16:30:00Z', 'Asia/Shanghai'), '2026-01-02');
  assert.throws(() => getDateKey('not-a-date', 'UTC'), /日期无效/);
  assert.throws(() => getDateKey(new Date(), 'Invalid/Zone'), /IANA/);
});

test('current minute, timezone-day TPD and rolling 60 minutes are counted separately', (t) => {
  const filePath = path.join(tempDir(t), 'metrics.json');
  let now = Date.parse('2026-01-01T16:30:00Z');
  const store = createMetricsStore(filePath, { timeZone: 'Asia/Shanghai', now: () => now });

  store.recordTokens('provider', 'model', 2, 3, Date.parse('2026-01-01T15:59:00Z')); // 当地 01-01
  store.recordTokens('provider', 'model', 4, 1, now);                               // 当地 01-02，当前分钟
  assert.deepEqual(store.getTokenStat('provider', 'model'), {
    tokensCurrentMinute: 5,
    tokensToday: 5,
    tokensLast60Minutes: 10,
    tokensLastHour: 10,
  });

  now = Date.parse('2026-01-01T17:01:00Z');
  assert.deepEqual(store.getTokenStat('provider', 'model'), {
    tokensCurrentMinute: 0,
    tokensToday: 5,
    tokensLast60Minutes: 5,
    tokensLastHour: 5,
  });
  store.close();
});

test('tokenUsage persists, reloads and invalid date keys fail closed', (t) => {
  const filePath = path.join(tempDir(t), 'metrics.json');
  const timestamp = Date.parse('2026-09-25T12:34:00Z');
  const first = createMetricsStore(filePath, { timeZone: 'Asia/Shanghai', now: () => timestamp });
  first.recordTokens('provider', 'model', 7, 11, timestamp);
  first.flushNow({ throwOnError: true });
  const persisted = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.ok(persisted.tokenUsage['2026-09-25']['provider|model']);
  first.close();

  const second = createMetricsStore(filePath, { timeZone: 'Asia/Shanghai', now: () => timestamp });
  assert.equal(second.getTokenStat('provider', 'model').tokensToday, 18);
  second.close();

  fs.writeFileSync(filePath, JSON.stringify({
    samples: {},
    ema: {},
    trends: [],
    tokenUsage: {
      '2026-02-30': { 'provider|model': { tokensIn: 999, tokensOut: 999, buckets: {} } },
      '2026-09-25': { 'provider|model': { tokensIn: 1, tokensOut: 2, buckets: {} } },
    },
  }));
  const third = createMetricsStore(filePath, { timeZone: 'Asia/Shanghai', now: () => timestamp });
  const snapshot = third.getTokenUsageSnapshot();
  assert.equal(snapshot['2026-02-30'], undefined);
  assert.equal(snapshot['2026-09-25']['provider|model'].tokensIn, 1);
  assert.throws(() => third.recordTokens('provider', 'model', 1, 1, Number.NaN), /时间无效/);
  third.close();
});
