'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLaunchFeed } = require('./lib/model-launches');

test('disabled channels have zero records, no dates, and never fetch', async () => {
  let requests = 0;
  const feed = createLaunchFeed({
    now: () => Date.parse('2026-09-17T12:00:00Z'),
    fetchJSON: async () => {
      requests++;
      return { data: [{ id: 'example/model', created: 1789642800 }] };
    },
  });
  const result = await feed.get([
    { name: 'bigmodel-sub', enabled: false, type: 'oauth', baseURL: 'https://example.invalid/v1' },
    { name: 'openrouter', enabled: false },
    { name: 'agnes', enabled: false, baseURL: 'https://example.invalid/v1' },
  ]);
  assert.equal(requests, 0);
  assert.equal(result.launchProviders.length, 3);
  for (const provider of result.launchProviders) {
    assert.equal(provider.status, 'disabled');
    assert.equal(provider.count, 0);
    assert.equal(provider.checkedAt, null);
    assert.equal(provider.lastAttemptAt, null);
    assert.equal(provider.launchedAt, undefined);
    assert.equal(provider.createdAt, undefined);
  }
  assert.deepEqual(result.newModels, []);
  assert.deepEqual(result.directoryModels, []);
});

test('disabling a channel suppresses cached records and dates without another fetch', async () => {
  let requests = 0;
  const feed = createLaunchFeed({
    now: () => Date.parse('2026-09-17T12:00:00Z'),
    fetchJSON: async () => {
      requests++;
      return { data: [{ id: 'example/model', created: 1789642800 }] };
    },
  });
  const enabled = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(enabled.newModels.length, 1);
  const disabled = await feed.get([{ name: 'openrouter', enabled: false }]);
  assert.equal(requests, 1);
  assert.equal(disabled.launchProviders[0].status, 'disabled');
  assert.equal(disabled.launchProviders[0].count, 0);
  assert.equal(disabled.launchProviders[0].checkedAt, null);
  assert.equal(disabled.launchProviders[0].lastAttemptAt, null);
  assert.deepEqual(disabled.newModels, []);
  assert.deepEqual(disabled.directoryModels, []);
});
