'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRuntimeTracker } = require('./lib/server/runtime-tracker');
const { createPersistenceHealth } = require('./lib/server/persistence-health');
const {
  createRuntimeSnapshot,
  evaluateAlerts,
  sanitizeSnapshot,
} = require('./lib/server/runtime-snapshot');

test('runtime tracker follows start, phase, finish, and abort with a fixed clock', () => {
  let now = 1000;
  const tracker = createRuntimeTracker({ now: () => now });
  const chat = tracker.start({ kind: 'chat', phase: 'received' });
  const embedding = tracker.start({ kind: 'embeddings', phase: 'queued' });

  now = 2000;
  assert.equal(tracker.setPhase(chat, 'upstream'), true);
  now = 3000;
  const active = tracker.snapshot();
  assert.equal(active.active, 2);
  assert.equal(active.kind.chat.active, 1);
  assert.equal(active.kind.embeddings.active, 1);
  assert.equal(active.phase.upstream.active, 1);
  assert.deepEqual(active.oldest, {
    requestId: chat,
    kind: 'chat',
    phase: 'upstream',
    startedAt: 1000,
    ageMs: 2000,
  });

  now = 3500;
  assert.equal(tracker.finish(chat, { ok: true }), true);
  now = 3600;
  assert.equal(tracker.finish(embedding, { ok: false }), true);
  now = 4000;
  const aborted = tracker.start({ kind: 'chat' });
  now = 4100;
  assert.equal(tracker.abort(aborted), true);
  assert.equal(tracker.finish(aborted), false, 'a settled request must be idempotent');

  const settled = tracker.snapshot();
  assert.equal(settled.active, 0);
  assert.equal(settled.oldest, null);
  assert.equal(settled.counters.started, 3);
  assert.equal(settled.counters.finished, 2);
  assert.equal(settled.counters.aborted, 1);
  assert.equal(settled.counters.success, 1);
  assert.equal(settled.counters.failure, 1);
  assert.equal(settled.kind.chat.finished, 1);
  assert.equal(settled.kind.chat.aborted, 1);
  assert.equal(settled.kind.embeddings.failure, 1);
});

test('runtime tracker does not retain arbitrary or credential-shaped labels', () => {
  const privateValue = 'Bearer ' + ['fixture', 'private', 'credential'].join('-');
  const tracker = createRuntimeTracker({ now: () => 1234 });
  const id = tracker.start({ kind: privateValue, phase: 'line\nbreak' });
  const snapshot = tracker.snapshot();
  assert.equal(snapshot.kind.unknown.active, 1);
  assert.equal(snapshot.phase.received.active, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture|private|credential|line\\nbreak/);
  assert.equal(tracker.finish(id, { error: privateValue }), true);
});

test('persistence health reports success, failure, and staleness without error text or paths', () => {
  let now = 1000;
  const health = createPersistenceHealth({ now: () => now, staleAfterMs: 5000 });
  health.begin();
  now = 1250;
  let snapshot = health.recordSuccess({ startedAt: 1000 });
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.healthy, true);
  assert.equal(snapshot.lastLatencyMs, 250);

  now = 6500;
  snapshot = health.snapshot();
  assert.equal(snapshot.status, 'stale');
  assert.equal(snapshot.healthy, false);
  assert.equal(snapshot.ageMs, 5250);

  const privateValue = 'fixture-private-path' + '/config.json';
  now = 6600;
  snapshot = health.recordFailure({ code: 'EACCES', message: privateValue, path: privateValue });
  assert.equal(snapshot.status, 'error');
  assert.equal(snapshot.lastErrorCode, 'EACCES');
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture-private-path|config\.json/);
});

test('runtime snapshot accepts data and sync function providers and redacts secrets recursively', () => {
  const privateValue = 'Bearer ' + ['fixture', 'private', 'credential'].join('-');
  let now = 10000;
  const tracker = createRuntimeTracker({ now: () => now });
  const runtimeSnapshot = createRuntimeSnapshot({
    now: () => now,
    runtime: tracker,
    sources: {
      cache: { enabled: true, hits: 12, misses: 1, headers: { Authorization: privateValue } },
      replay: () => ({ enabled: true, size: 2, maxEntries: 10, note: privateValue }),
      capacity: { active: 1, max: 4 },
      sync: { providers: { alpha: { status: 'ok', lastAttemptAt: now } } },
      oauth: { entries: [{ status: 'ok', expiresAt: now + 3600000 }] },
      persistence: createPersistenceHealth({ now: () => now }),
    },
  });

  tracker.start({ kind: 'chat' });
  now += 1000;
  const snapshot = runtimeSnapshot.snapshot();
  assert.equal(snapshot.generatedAt, 11000);
  assert.equal(snapshot.runtime.active, 1);
  assert.equal(snapshot.cache.headers.Authorization, '[REDACTED]');
  assert.match(snapshot.replay.note, /Bearer \[REDACTED\]/);
  assert.equal(snapshot.persistence.status, 'unknown');
  assert.equal(snapshot.alerts.length, 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture-private|private-credential/);
});

test('source failures and promises produce static redacted errors', () => {
  const privateValue = 'sk-' + ['fixture', 'private', 'credential', '123456'].join('-');
  const snapshot = createRuntimeSnapshot({
    now: () => 42,
    sources: {
      cache: () => { throw new Error(privateValue); },
      replay: () => Promise.resolve({ note: privateValue }),
    },
  }).snapshot();
  assert.deepEqual(snapshot.cache, { status: 'error', error: 'provider_failed' });
  assert.deepEqual(snapshot.replay, { status: 'error', error: 'async_provider_unsupported' });
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture|private|credential|sk-/);
});

test('alerts evaluator covers persist, oauth, capacity, replay, cache, sync, provider, all-failed, and stuck', () => {
  const at = 200000;
  const snapshot = {
    generatedAt: at,
    runtime: {
      counters: { finished: 4, success: 0, failure: 4 },
      oldest: { ageMs: 5000 },
    },
    persistence: { status: 'error', consecutiveFailures: 2 },
    oauth: { entries: [{ status: 'ok', expiresAt: at + 1000 }] },
    capacity: { active: 10, max: 10, queued: 2, rejected: 1 },
    replay: { enabled: true, size: 95, maxEntries: 100 },
    cache: { enabled: true, size: 95, maxEntries: 100, hitRate: 0, hits: 0, misses: 20 },
    sync: { providers: { alpha: { status: 'error' } } },
    provider: { providers: [{ enabled: true, status: 'failed' }] },
  };
  const alerts = evaluateAlerts(snapshot, {
    now: at,
    stuckAfterMs: 1000,
    oauthWarningMs: 5000,
  });
  assert.deepEqual(alerts.map((alert) => alert.type), [
    'persist',
    'oauth',
    'capacity',
    'replay',
    'cache',
    'sync',
    'provider',
    'all-failed',
    'stuck',
  ]);
  assert.ok(alerts.every((alert) => ['warning', 'critical'].includes(alert.severity)));
});

test('sanitizeSnapshot bounds arrays and handles circular data', () => {
  const value = { accessToken: 'hidden', items: new Array(105).fill('value') };
  value.self = value;
  const clean = sanitizeSnapshot(value);
  assert.equal(clean.accessToken, '[REDACTED]');
  assert.equal(clean.items.length, 101);
  assert.equal(clean.items.at(-1), '[TRUNCATED]');
  assert.equal(clean.self, '[CIRCULAR]');
});
