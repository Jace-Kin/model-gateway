'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureFreshToken } = require('./lib/oauth');

function provider(name) {
  return {
    name,
    oauth: {
      accessToken: ['old', 'access', 'token'].join('-'),
      refreshToken: ['refresh', 'token'].join('-'),
      expiresAt: 0,
    },
  };
}

test('concurrent OAuth callers share one refresh and invoke the callback once', async () => {
  const key = `oauth-success-${process.pid}-${Date.now()}`;
  const account = provider(key);
  let refreshCalls = 0;
  let callbackCalls = 0;
  let releaseRefresh;
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
  const injectedRefresh = async () => {
    refreshCalls += 1;
    await refreshGate;
    return {
      accessToken: ['new', 'access', 'token'].join('-'),
      refreshToken: ['new', 'refresh', 'token'].join('-'),
      expiresAt: Date.now() + 3600000,
      scope: 'injected',
    };
  };

  const first = ensureFreshToken(account, {
    key,
    refreshToken: injectedRefresh,
    onTokenRefreshed: async () => { callbackCalls += 1; },
  });
  const second = ensureFreshToken(account, {
    key,
    refreshToken: injectedRefresh,
    onTokenRefreshed: async () => { callbackCalls += 1; },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshCalls, 1);
  releaseRefresh();

  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(firstResult, secondResult);
  assert.equal(firstResult.refreshed, true);
  assert.equal(firstResult.accessToken, 'new-access-token');
  assert.equal(callbackCalls, 1);
  assert.equal(account.oauth.accessToken, 'new-access-token');
  assert.equal(account.oauth.refreshToken, 'new-refresh-token');
});

test('a failed OAuth refresh removes the flight so the next caller can retry', async () => {
  const key = `oauth-retry-${process.pid}-${Date.now()}`;
  const account = provider(key);
  let refreshCalls = 0;
  const injectedRefresh = async () => {
    refreshCalls += 1;
    if (refreshCalls === 1) throw new Error('injected refresh failure');
    return {
      accessToken: ['recovered', 'access', 'token'].join('-'),
      refreshToken: ['recovered', 'refresh', 'token'].join('-'),
      expiresAt: Date.now() + 3600000,
    };
  };

  await assert.rejects(
    ensureFreshToken(account, { key, refreshToken: injectedRefresh }),
    /injected refresh failure/,
  );
  const retry = await ensureFreshToken(account, { key, refreshToken: injectedRefresh });
  assert.equal(refreshCalls, 2);
  assert.equal(retry.refreshed, true);
  assert.equal(retry.accessToken, 'recovered-access-token');
  assert.equal(account.oauth.accessToken, 'recovered-access-token');
});
