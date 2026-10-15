'use strict';
// oauth 凭据管理测试：自动刷新、强制刷新、单飞、请求头、凭据判断。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ensureFreshToken, anthropicHeaders, hasCredentials, expiryInfo, CLAUDE_OAUTH_CLIENT_ID } = require('./lib/oauth');

const MIN = 60 * 1000;
const HOUR = 3600 * 1000;

test('ensureFreshToken throws when no OAuth credentials are configured', async () => {
  await assert.rejects(ensureFreshToken({ oauth: {} }), /未配置 OAuth 凭据/);
  await assert.rejects(ensureFreshToken({}), /未配置 OAuth 凭据/);
});

test('fresh token is returned without refreshing', async () => {
  const provider = { oauth: { accessToken: 'test-old-token', refreshToken: 'r', expiresAt: Date.now() + 30 * MIN } };
  let refreshed = 0;
  const out = await ensureFreshToken(provider, { refreshToken: async () => { refreshed++; return {}; } });
  assert.equal(out.refreshed, false);
  assert.equal(out.accessToken, 'test-old-token');
  assert.equal(refreshed, 0);
});

test('expired token triggers refresh and writes back provider.oauth', async () => {
  const provider = { name: 'claude', oauth: { accessToken: 'test-old-token', refreshToken: 'r', expiresAt: Date.now() - MIN } };
  const out = await ensureFreshToken(provider, {
    refreshToken: async () => ({ accessToken: 'test-new-token', refreshToken: 'r2', expiresAt: Date.now() + HOUR, scope: 'read' }),
  });
  assert.equal(out.refreshed, true);
  assert.equal(out.accessToken, 'test-new-token');
  assert.equal(provider.oauth.accessToken, 'test-new-token');
  assert.equal(provider.oauth.refreshToken, 'r2');
  assert.ok(provider.oauth.lastRefresh > 0);
});

test('force=true refreshes even when token is fresh', async () => {
  const provider = { oauth: { accessToken: 'test-old-token', refreshToken: 'r', expiresAt: Date.now() + HOUR } };
  const out = await ensureFreshToken(provider, {
    force: true,
    refreshToken: async () => ({ accessToken: 'test-forced-token' }),
  });
  assert.equal(out.refreshed, true);
  assert.equal(provider.oauth.accessToken, 'test-forced-token');
});

test('openai-codex refresh is explicitly unsupported', async () => {
  const provider = { oauth: { kind: 'openai-codex', refreshToken: 'r', expiresAt: Date.now() - MIN } };
  await assert.rejects(ensureFreshToken(provider), /openai-codex OAuth 刷新暂未支持/);
});

test('concurrent ensureFreshToken calls share a single refresh flight', async () => {
  const provider = { name: 'claude', oauth: { accessToken: 'test-old-token', refreshToken: 'r', expiresAt: Date.now() - MIN } };
  let refreshCalls = 0;
  const refreshToken = async () => { refreshCalls++; await new Promise((r) => setTimeout(r, 10)); return { accessToken: 'test-single-token' }; };
  const [a, b] = await Promise.all([ensureFreshToken(provider, { refreshToken }), ensureFreshToken(provider, { refreshToken })]);
  assert.equal(a.refreshed, true);
  assert.equal(b.refreshed, true);
  assert.equal(refreshCalls, 1, 'refresh must be single-flight');
});

test('anthropicHeaders returns OAuth headers with extras', () => {
  const h = anthropicHeaders('token', { Accept: 'text/event-stream' });
  assert.equal(h.Authorization, 'Bearer token');
  assert.equal(h['anthropic-version'], '2023-06-01');
  assert.equal(h['anthropic-beta'], 'oauth-2025-04-20');
  assert.equal(h.Accept, 'text/event-stream');
  assert.equal(CLAUDE_OAUTH_CLIENT_ID.length > 10, true);
});

test('hasCredentials and expiryInfo reflect token state', () => {
  assert.equal(hasCredentials({ oauth: { accessToken: 'test-access-token' } }), true);
  assert.equal(hasCredentials({ oauth: { refreshToken: 'r' } }), true);
  assert.equal(hasCredentials({ oauth: {} }), false);
  const fresh = expiryInfo({ oauth: { accessToken: 'test-access-token', expiresAt: Date.now() + 10 * MIN } });
  assert.equal(fresh.hasToken, true);
  assert.equal(fresh.expiresInMin, 10);
  assert.equal(expiryInfo({ oauth: {} }).expiresAt, null);
});

test('refreshClaudeToken parses success response and falls back refresh token', async () => {
  const { refreshClaudeToken } = require('./lib/oauth');
  const post = async () => ({
    status: 200,
    json: { access_token: 'fresh-token', expires_in: 3600, scope: 'read' },
    text: '',
  });
  const out = await refreshClaudeToken('old-refresh', post);
  assert.equal(out.accessToken, 'fresh-token');
  assert.equal(out.refreshToken, 'old-refresh', 'keeps old refresh token when server does not rotate');
  assert.ok(out.expiresAt > Date.now());
});

test('refreshClaudeToken throws on non-200 with error description', async () => {
  const { refreshClaudeToken } = require('./lib/oauth');
  const post = async () => ({
    status: 400,
    json: { error: 'invalid_grant', error_description: 'expired' },
    text: '',
  });
  await assert.rejects(refreshClaudeToken('bad', post), /Claude OAuth 刷新失败 HTTP 400/);
});