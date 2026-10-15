'use strict';
// 订阅账号 OAuth 凭据管理：token 自动刷新 + 请求头构造。
// 支持 Claude 订阅（Claude Code 的 OAuth 凭据，含 PKCE refresh）；
// OpenAI Codex 订阅留有 kind 扩展位，刷新端点确认后再启用。

const https = require('https');

// Claude Code 官方 OAuth 客户端 ID（公开常量）
const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

function postForm(hostname, path, bodyObj, headers = {}, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const body = JSON.stringify(bodyObj);
    const req = https.request(
      { hostname, path, method: 'POST', timeout: timeoutMs,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) {}
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('OAuth 刷新请求超时')));
    req.on('error', (e) => resolve({ status: 0, err: e.message }));
    req.write(body);
    req.end();
  });
}

// 刷新 Claude 订阅 token；成功返回新凭据对象，失败抛错
// post 可注入（测试用 mock 替代真实 https 请求），默认 postForm
async function refreshClaudeToken(refreshToken, post = postForm) {
  const r = await post('console.anthropic.com', '/v1/oauth/token', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: CLAUDE_OAUTH_CLIENT_ID,
  });
  if (r.status !== 200 || !r.json?.access_token) {
    throw new Error(`Claude OAuth 刷新失败 HTTP ${r.status}: ${(r.json?.error_description || r.json?.error || r.text || '').slice(0, 120)}`);
  }
  return {
    accessToken: r.json.access_token,
    refreshToken: r.json.refresh_token || refreshToken, // 服务端可能不轮换 refresh_token
    expiresAt: r.json.expires_in ? Date.now() + r.json.expires_in * 1000 : Date.now() + 3600 * 1000,
    scope: r.json.scope || null,
  };
}

// 确保渠道凭据新鲜：默认过期前 5 分钟自动刷新；force=true 强制刷新（401 自愈用）
// 刷新成功后回写 provider.oauth（调用方负责 saveConfig）
const refreshFlights = new Map();
async function ensureFreshToken(provider, opts = {}) {
  const o = provider.oauth || {};
  if (!o.refreshToken && !o.accessToken) throw new Error('订阅渠道未配置 OAuth 凭据');
  const fresh = !opts.force && o.expiresAt && o.expiresAt - Date.now() > 5 * 60 * 1000;
  if (fresh || !o.refreshToken) return { accessToken: o.accessToken, refreshed: false };
  if (o.kind === 'openai-codex') throw new Error('openai-codex OAuth 刷新暂未支持（待确认端点）');
  const key = opts.key || provider.name || provider;
  if (refreshFlights.has(key)) return refreshFlights.get(key);
  const flight = (async () => {
    const refresh = typeof opts.refreshToken === 'function' ? opts.refreshToken : refreshClaudeToken;
    const next = await refresh(o.refreshToken);
    provider.oauth = { ...o, ...next, lastRefresh: Date.now() };
    if (typeof opts.onTokenRefreshed === 'function') await opts.onTokenRefreshed(provider, next);
    return { accessToken: next.accessToken, refreshed: true };
  })().finally(() => refreshFlights.delete(key));
  refreshFlights.set(key, flight);
  return flight;
}

// Anthropic OAuth 请求头
function anthropicHeaders(accessToken, extra = {}) {
  return {
    Authorization: `Bearer ${accessToken}`,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'oauth-2025-04-20',
    ...extra,
  };
}

// 渠道凭据是否配置完整
function hasCredentials(provider) {
  const o = provider.oauth || {};
  return !!(o.accessToken || o.refreshToken);
}

// 订阅 token 过期信息（工作台展示）
function expiryInfo(provider) {
  const o = provider.oauth || {};
  if (!o.expiresAt) return { hasToken: !!o.accessToken, expiresAt: null };
  return { hasToken: !!o.accessToken, expiresAt: o.expiresAt, expiresInMin: Math.round((o.expiresAt - Date.now()) / 60000) };
}

module.exports = { CLAUDE_OAUTH_CLIENT_ID, refreshClaudeToken, ensureFreshToken, anthropicHeaders, hasCredentials, expiryInfo };
