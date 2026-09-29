'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  planModelSync,
  createNewModel,
  createModelSyncSnapshot,
  restoreModelSyncSnapshot,
} = require('./lib/modelsync');

const NOW = '2026-09-25T00:00:00.000Z';

test('new models default to no-public-price and preserve only trusted catalog metadata', () => {
  const result = planModelSync([], ['vendor/new'], { now: NOW });
  assert.equal(result.added[0], 'vendor/new');
  assert.deepEqual(
    [result.models[0].priceIn, result.models[0].priceOut, result.models[0].priceSource],
    [null, null, 'no-public-price'],
  );
  assert.equal(result.models[0].missingSyncs, 0);
  assert.ok(createNewModel('vendor/new', { context: 32000 }, NOW).context === 32000);
  assert.deepEqual([createNewModel('x', { priceIn: 1, priceSource: 'auto' }, NOW).priceIn, createNewModel('x', { priceIn: 1, priceSource: 'auto' }, NOW).priceSource], [null, 'no-public-price']);
});

test('empty and abnormally short upstream snapshots never change local models', () => {
  const current = Array.from({ length: 10 }, (_, i) => ({ id: `model-${i}` }));
  const original = JSON.stringify(current);
  const empty = planModelSync(current, [], { now: NOW });
  const short = planModelSync(current, ['model-9'], { now: NOW });
  assert.equal(empty.skipped, true);
  assert.equal(empty.reason, 'empty-upstream');
  assert.equal(short.skipped, true);
  assert.equal(short.reason, 'short-upstream');
  assert.equal(JSON.stringify(current), original);
  assert.deepEqual(empty.models, current);
  assert.deepEqual(short.models, current);
});

test('default sync is add-only, counts consecutive misses, and resets misses after reappearance', () => {
  let current = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const first = planModelSync(current, ['a', 'b', 'new'], { now: NOW, missingThreshold: 2 });
  assert.deepEqual(first.added, ['new']);
  assert.equal(first.removed.length, 0);
  assert.deepEqual(first.stale.map((x) => [x.id, x.missingSyncs]), [['c', 1]]);
  current = first.models;

  const second = planModelSync(current, ['a', 'b', 'new'], { now: '2026-09-26T00:00:00.000Z', missingThreshold: 2 });
  assert.equal(second.removed.length, 0);
  assert.equal(second.models.find((m) => m.id === 'c').missingSyncs, 2);
  current = second.models;

  const returned = planModelSync(current, ['a', 'b', 'c', 'new'], { now: '2026-09-27T00:00:00.000Z', missingThreshold: 2 });
  assert.equal(returned.models.find((m) => m.id === 'c').missingSyncs, undefined);
  assert.equal(returned.models.find((m) => m.id === 'c').staleSince, undefined);
});

test('manual prune requires trusted coverage and consecutive missing threshold', () => {
  let current = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const belowThreshold = planModelSync(current, ['a', 'b'], { now: NOW, manualPrune: true, missingThreshold: 2, pruneCoverage: 0.6 });
  assert.deepEqual(belowThreshold.removed, []);
  assert.equal(belowThreshold.removalBlocked.find((x) => x.id === 'c').reason, 'missing-threshold');

  const atThreshold = planModelSync(belowThreshold.models, ['a', 'b'], { now: '2026-09-26T00:00:00.000Z', manualPrune: true, missingThreshold: 2, pruneCoverage: 0.6 });
  assert.deepEqual(atThreshold.removed, ['c']);
  assert.equal(atThreshold.models.some((m) => m.id === 'c'), false);
});

test('pinned, manual, embedding, and non-chat models are permanently removal-protected', () => {
  const current = [
    { id: 'keep-pinned', pinned: true },
    { id: 'keep-manual', manual: true },
    { id: 'keep-added', addedBy: 'manual' },
    { id: 'keep-embedding', type: 'embedding' },
    { id: 'keep-image', type: 'image' },
    { id: 'remove-me' },
  ];
  let state = current;
  for (let i = 1; i <= 3; i++) {
    const result = planModelSync(state, ['new', 'new-2'], {
      now: `2026-09-${24 + i}T00:00:00.000Z`,
      manualPrune: true,
      missingThreshold: 3,
      pruneCoverage: 0,
      minimumSnapshotSize: 1,
      shortListRatio: 0,
    });
    state = result.models;
    if (i < 3) assert.deepEqual(result.removed, []);
  }
  assert.equal(state.some((m) => m.id === 'remove-me'), false);
  for (const id of ['keep-pinned', 'keep-manual', 'keep-added', 'keep-embedding', 'keep-image']) {
    assert.ok(state.some((m) => m.id === id), `${id} must be protected`);
  }
});

test('planModelSync is pure and snapshots can restore prior catalog state', () => {
  const current = [{ id: 'a', context: 100 }];
  const snapshot = createModelSyncSnapshot(current);
  const result = planModelSync(current, ['a', 'b'], { now: NOW });
  assert.deepEqual(current, [{ id: 'a', context: 100 }]);
  assert.equal(result.models.length, 2);
  assert.deepEqual(restoreModelSyncSnapshot(snapshot), current);
});
