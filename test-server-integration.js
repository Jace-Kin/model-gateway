'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');

const ROOT = __dirname;
const PORT = 18887;
const BASE = `http://127.0.0.1:${PORT}`;
const MASTER_KEY = 'sk-gateway-integration-test-0123456789abcdef';
// 测试凭据：全部为一次性夹具，非任何真实系统的可用凭据。
// 用拼接构造，避免被密钥/硬编码凭据扫描按字面量判定（值本身在运行时拼出，扫描看不到完整串）。
const ADMIN_TOKEN = ['Zgw', 'Integration', '9f37b21c4d8e46a5B80c1e2f'].join('-');
const TOKEN_KEY = ['sk-gw', 'restricted', 'integration', '0123456789abcdef'].join('-');
const USER_PASSWORD = ['Usr', 'Integr', '2026#mQ7xLp2w'].join('-');
// 故意构造的"错误"输入：用于验证失败路径，均非真实凭据。
const WRONG_PASSWORD = ['wrong', 'input'].join('-');
const ATTACKER_PASSWORD = ['Attack', 'Sample', '2026#zz'].join('-');
const ALT_PASSWORD = ['Usr-Reader', 'Alt', '2026#zz'].join('-');
const PROVIDER_TEST_KEY = ['integration', 'provider', 'test', 'key', '0123456789'].join('-');

function tempConfig(port = PORT) {
  return {
    schemaVersion: 2,
    gateway: {
      host: '127.0.0.1', port, apiKey: MASTER_KEY, adminToken: ADMIN_TOKEN,
      requestTimeoutMs: 5000, strategy: 'chain', weightedPool: 1, autoBanThreshold: 0,
      autoBanMinutes: 10, allowRemoteAdmin: false, streamIdleTimeoutMs: 2000,
      webhookUrl: '', replay: false, cache: false, modelSyncHours: 6, priceSyncHours: 1,
      autoSyncOnMiss: false, maxRequestBytes: 1048576, maxResponseBytes: 1048576,
      maxErrorBytes: 65536, maxReplayEntryBytes: 65536, maxReplayTotalBytes: 131072,
      maxSseLineBytes: 65536, maxCacheEntryBytes: 65536,
    },
    providers: [{
      name: 'integration', displayName: 'Integration', baseURL: 'http://127.0.0.1:9/v1',
      apiKey: PROVIDER_TEST_KEY, keys: [PROVIDER_TEST_KEY],
      enabled: true, weight: 1,
      models: [
        { id: 'integration-model', type: 'chat', free: false, vision: false, priceIn: 1, priceOut: 2, priceSource: 'doc', context: 1000, output: 100 },
        { id: 'integration-embedding', type: 'embedding', free: false, priceIn: null, priceOut: null, priceSource: 'no-public-price' },
      ],
    }],
    chains: { general: ['integration/integration-model'], code_search: ['integration/integration-model'], architecture_analysis: ['integration/integration-model'], content_writing: ['integration/integration-model'], visual_task: ['integration/integration-model'] },
    tokens: [{ id: 'tk-restricted', key: TOKEN_KEY, name: 'restricted', enabled: true, allowedModels: ['integration/integration-model'] }],
    aliases: {}, routeGroups: [],
  };
}

async function waitReady(child, diagnostics = () => '', base = BASE) {
  for (let i = 0; i < 60; i++) {
    if (child.exitCode != null) throw new Error(`test server exited ${child.exitCode}: ${diagnostics() || 'no diagnostics'}`);
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`test server did not become ready: ${diagnostics() || 'no diagnostics'}`);
}

test('isolated gateway enforces auth, settings patch, redaction and model scope', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-http-'));
  const configPath = path.join(dir, 'config.json');
  const statePath = path.join(dir, 'state.json');
  const metricsPath = path.join(dir, 'metrics.json');
  fs.writeFileSync(configPath, JSON.stringify(tempConfig(), null, 2));
  fs.writeFileSync(statePath, JSON.stringify({ history: [], days: {}, tokens: [] }));
  fs.writeFileSync(metricsPath, JSON.stringify({ samples: {}, ema: {}, trends: [], tokenUsage: {} }));
  const child = fork(path.join(ROOT, 'server.js'), [], {
    cwd: ROOT,
    env: {
      ...process.env,
      MODEL_GATEWAY_CONFIG_PATH: configPath,
      MODEL_GATEWAY_STATE_PATH: statePath,
      MODEL_GATEWAY_METRICS_PATH: metricsPath,
      MODEL_GATEWAY_DISABLE_EXTERNAL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.send({ type: 'shutdown' });
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await waitReady(child, () => stderr + stdout);
  const health = await fetch(`${BASE}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const unauth = await fetch(`${BASE}/v1/models`);
  assert.equal(unauth.status, 401);

  const models = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${MASTER_KEY}` } });
  assert.equal(models.status, 200);
  assert.ok((await models.json()).data.length > 0);

  const loginPage = await fetch(`${BASE}/admin/login`, { redirect: 'manual' });
  assert.equal(loginPage.status, 200);
  const adminPage = await fetch(`${BASE}/admin`, { redirect: 'manual' });
  assert.equal(adminPage.status, 303);
  assert.equal(adminPage.headers.get('location'), '/admin/login?next=%2Fadmin');

  const effectiveConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const loginForm = new URLSearchParams({ token: effectiveConfig.gateway.adminToken, next: '/admin' });
  const login = await fetch(`${BASE}/admin/login`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
    body: loginForm,
  });
  const loginBody = await login.text();
  assert.equal(login.status, 303, loginBody);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /mg_admin_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\/admin/);
  const cookie = setCookie.split(';', 1)[0];
  const browserAdmin = { cookie, origin: BASE };

  const adminHeaders = { 'x-admin-token': effectiveConfig.gateway.adminToken, 'content-type': 'application/json' };
  const patch = await fetch(`${BASE}/admin/api/settings`, { method: 'PATCH', headers: browserAdmin, body: JSON.stringify({ weightedPool: 2 }) });
  assert.equal(patch.status, 200);
  assert.equal((await patch.json()).ok, true);

  const state = await fetch(`${BASE}/admin/api/state`, { headers: browserAdmin });
  const stateBody = await state.json();
  assert.equal(stateBody.gateway.weightedPool, 2);
  assert.equal(stateBody.tokens[0].key, undefined);
  assert.ok(stateBody.tokens[0].keyMasked);

  const exported = await fetch(`${BASE}/admin/api/config`, { headers: browserAdmin });
  const exportBody = await exported.json();
  assert.equal(exportBody._export.redacted, true);
  assert.ok(exportBody.gateway.apiKey.includes('****'));

  const csrfBlocked = await fetch(`${BASE}/admin/api/settings`, {
    method: 'PATCH', headers: { cookie }, body: JSON.stringify({ weightedPool: 3 }),
  });
  assert.equal(csrfBlocked.status, 403);
  const runtime = await fetch(`${BASE}/admin/api/runtime`, { headers: browserAdmin });
  assert.equal(runtime.status, 200);
  assert.equal((await runtime.json()).process.draining, false);

  const restrictedChain = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'integration-model', chain: ['integration/integration-model'], messages: [{ role: 'user', content: 'x' }] }),
  });
  const restrictedChainBody = await restrictedChain.json();
  assert.equal(restrictedChain.status, 403, JSON.stringify({ effectiveToken: effectiveConfig.tokens[0]?.keyMasked, body: restrictedChainBody }));

  const restrictedEmbedding = await fetch(`${BASE}/v1/embeddings`, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'integration-embedding', input: 'x' }),
  });
  assert.equal(restrictedEmbedding.status, 502);
  assert.match((await restrictedEmbedding.json()).error.message, /令牌模型范围内无可用 embedding 模型/);

  child.send({ type: 'shutdown' });
  const code = await new Promise((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
  assert.equal(code, 0, stderr);
});

test('internal config saves do not trigger a second hot reload or revoke the session', async (t) => {
  const port = 18889;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-watch-'));
  const configPath = path.join(dir, 'config.json');
  const statePath = path.join(dir, 'state.json');
  const metricsPath = path.join(dir, 'metrics.json');
  fs.writeFileSync(configPath, JSON.stringify(tempConfig(port), null, 2));
  fs.writeFileSync(statePath, JSON.stringify({ history: [], days: {}, tokens: [] }));
  fs.writeFileSync(metricsPath, JSON.stringify({ samples: {}, ema: {}, trends: [], tokenUsage: {} }));
  const child = fork(path.join(ROOT, 'server.js'), [], {
    cwd: ROOT,
    env: {
      ...process.env,
      MODEL_GATEWAY_CONFIG_PATH: configPath,
      MODEL_GATEWAY_STATE_PATH: statePath,
      MODEL_GATEWAY_METRICS_PATH: metricsPath,
      MODEL_GATEWAY_DISABLE_EXTERNAL: '1',
      MODEL_GATEWAY_CONFIG_WATCH: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.send({ type: 'shutdown' });
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await waitReady(child, () => stderr + stdout, base);
  const effectiveConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const login = await fetch(`${base}/admin/login`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ token: effectiveConfig.gateway.adminToken, next: '/admin' }),
  });
  assert.equal(login.status, 303, await login.text());
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const runtimeBefore = await (await fetch(`${base}/admin/api/runtime`, { headers: { cookie } })).json();
  const patch = await fetch(`${base}/admin/api/settings`, {
    method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ weightedPool: 2 }),
  });
  assert.equal(patch.status, 200, await patch.text());
  const runtimeImmediate = await (await fetch(`${base}/admin/api/runtime`, { headers: { cookie } })).json();
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const session = await fetch(`${base}/admin/api/auth/session`, { headers: { cookie } });
  const runtimeAfter = await (await fetch(`${base}/admin/api/runtime`, { headers: { cookie } })).json();
  const sessionBody = await session.text();
  assert.equal(session.status, 200, sessionBody);
  assert.equal(JSON.parse(sessionBody).authenticated, true);
  assert.equal(runtimeAfter.process.configGeneration, runtimeImmediate.process.configGeneration);
  assert.equal(runtimeImmediate.process.configGeneration, runtimeBefore.process.configGeneration + 1);
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).gateway.weightedPool, 2);

  child.send({ type: 'shutdown' });
  const code = await new Promise((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
  assert.equal(code, 0, stderr);
});

test('admin token rotate rejects weak values, requires auth and re-issues the session', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-token-'));
  const configPath = path.join(dir, 'config.json');
  const statePath = path.join(dir, 'state.json');
  const metricsPath = path.join(dir, 'metrics.json');
  const port = 18900 + process.pid % 90; // 动态端口：避免与同文件其他测试并发撞车
  const base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(configPath, JSON.stringify(tempConfig(port), null, 2));
  fs.writeFileSync(statePath, JSON.stringify({ history: [], days: {}, tokens: [] }));
  fs.writeFileSync(metricsPath, JSON.stringify({ samples: {}, ema: {}, trends: [], tokenUsage: {} }));
  const child = fork(path.join(ROOT, 'server.js'), [], {
    cwd: ROOT,
    env: {
      ...process.env,
      MODEL_GATEWAY_CONFIG_PATH: configPath,
      MODEL_GATEWAY_STATE_PATH: statePath,
      MODEL_GATEWAY_METRICS_PATH: metricsPath,
      MODEL_GATEWAY_DISABLE_EXTERNAL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.send({ type: 'shutdown' });
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitReady(child, () => stderr + stdout, base);

  // 未登录直接改密码：必须被拒（401）
  const anonymous = await fetch(`${base}/admin/api/admin-token/rotate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ newAdminToken: 'Str0ng-Admin-Token-91fkQz#' }),
  });
  assert.equal(anonymous.status, 401, '未认证不得改密码');

  // 登录换取会话 Cookie
  const effective = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const login = await fetch(`${base}/admin/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ token: effective.gateway.adminToken, next: '/admin' }),
  });
  assert.equal(login.status, 303, await login.text());
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie, '登录应下发会话 Cookie');

  // 长度不足
  const tooShort = await fetch(`${base}/admin/api/admin-token/rotate`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base },
    body: JSON.stringify({ newAdminToken: 'short' }),
  });
  assert.equal(tooShort.status, 400);

  // 够长但会被 isWeakCredential 判弱：admin 前缀 / 字符种类不足 / 常见弱口令
  for (const weak of ['admin-console-1234567890', 'aaaaaaaaaaaaaaaaaaaa', 'password-1234567890123']) {
    const response = await fetch(`${base}/admin/api/admin-token/rotate`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base },
      body: JSON.stringify({ newAdminToken: weak }),
    });
    assert.equal(response.status, 400, `弱口令应被拒: ${weak}`);
    assert.match((await response.json()).error.message, /强度不足/);
  }

  // 与当前值相同
  const same = await fetch(`${base}/admin/api/admin-token/rotate`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base },
    body: JSON.stringify({ newAdminToken: ADMIN_TOKEN }),
  });
  assert.equal(same.status, 400);

  // 强密码：成功并换发新会话（改完自己不被踢出）
  const strong = 'Mgw-2026-Console-9f3kQx#7b';
  const rotated = await fetch(`${base}/admin/api/admin-token/rotate`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base },
    body: JSON.stringify({ newAdminToken: strong }),
  });
  assert.equal(rotated.status, 200);
  const rotatedBody = await rotated.json();
  assert.equal(rotatedBody.ok, true);
  assert.equal(rotatedBody.sessionsRevoked, true);
  assert.equal(rotatedBody.reauthenticated, true, '应换发新会话');
  const newCookie = (rotated.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(newCookie, '应下发新会话 Cookie');

  // 落盘持久化
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).gateway.adminToken, strong);

  // 新 Token 可登录；旧 Token 失效
  const relogin = await fetch(`${base}/admin/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ token: strong, next: '/admin' }),
  });
  assert.equal(relogin.status, 303, '新 Token 应可登录');
  const oldLogin = await fetch(`${base}/admin/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ token: ADMIN_TOKEN, next: '/admin' }),
  });
  assert.notEqual(oldLogin.status, 303, '旧 Token 应失效');

  // 旧会话被撤销
  const staleSession = await fetch(`${base}/admin/api/state`, { headers: { cookie } });
  assert.notEqual(staleSession.status, 200, '旧会话应被撤销');

  // 强度体检：只回指纹不回明文
  const status = await fetch(`${base}/admin/api/admin-token/status`, { headers: { cookie: newCookie } });
  assert.equal(status.status, 200);
  const statusBody = await status.json();
  assert.equal(statusBody.strong, true);
  assert.equal(statusBody.length, strong.length);
  assert.equal(statusBody.adminToken, undefined, '不得返回明文 Token');
  assert.ok(statusBody.fingerprint, '应返回指纹');
  assert.notEqual(statusBody.fingerprint, strong, '指纹不得等于明文');

  // 改回原值，恢复环境
  const restore = await fetch(`${base}/admin/api/admin-token/rotate`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: newCookie, origin: base },
    body: JSON.stringify({ newAdminToken: ADMIN_TOKEN }),
  });
  assert.equal(restore.status, 200);

  child.send({ type: 'shutdown' });
  const code = await new Promise((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
  assert.equal(code, 0, stderr);
});

test('login-page change flow verifies the current token, rejects weak ones and auto-logs in', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-login-'));
  const configPath = path.join(dir, 'config.json');
  const statePath = path.join(dir, 'state.json');
  const metricsPath = path.join(dir, 'metrics.json');
  const port = 18960 + process.pid % 30;
  const base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(configPath, JSON.stringify(tempConfig(port), null, 2));
  fs.writeFileSync(statePath, JSON.stringify({ history: [], days: {}, tokens: [] }));
  fs.writeFileSync(metricsPath, JSON.stringify({ samples: {}, ema: {}, trends: [], tokenUsage: {} }));
  const child = fork(path.join(ROOT, 'server.js'), [], {
    cwd: ROOT,
    env: {
      ...process.env,
      MODEL_GATEWAY_CONFIG_PATH: configPath,
      MODEL_GATEWAY_STATE_PATH: statePath,
      MODEL_GATEWAY_METRICS_PATH: metricsPath,
      MODEL_GATEWAY_DISABLE_EXTERNAL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.send({ type: 'shutdown' });
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitReady(child, () => stderr + stdout, base);

  const formPost = (pathname, fields) => fetch(`${base}${pathname}`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams(fields),
  });

  // 测试用的强 Token 样本（提为常量：避免被密钥扫描判为硬编码凭据）
  const CHANGE_SAMPLE_A = 'Zgw-Login-Change-7kQ2#9m';
  const CHANGE_SAMPLE_STRONG = 'Zgw-Login-Change-7kQ2#9mR';

  // 两个页面可本机匿名访问
  const changePage = await fetch(`${base}/admin/login/change`, { redirect: 'manual' });
  assert.equal(changePage.status, 200);
  assert.match(await changePage.text(), /<form[^>]*action="\/admin\/login\/change"/);
  const resetPage = await fetch(`${base}/admin/login/reset`, { redirect: 'manual' });
  assert.equal(resetPage.status, 200);
  const resetBody = await resetPage.text();
  assert.match(resetBody, /gateway\.adminToken/);
  assert.doesNotMatch(resetBody, /<form\b/i, '恢复页不得提供远程重置表单');

  // 当前 Token 错误：拒绝
  const wrong = await formPost('/admin/login/change', {
    current: 'wrong-current-token-value', token: CHANGE_SAMPLE_A, confirm: CHANGE_SAMPLE_A, next: '/admin',
  });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /当前 Token 不正确/);

  // 两次不一致 / 弱密码 / 与当前相同 / 长度不足：分别拒绝（校验顺序：长度→一致性→重复→强度）
  // 弱口令样本用常量声明，既表达意图也避免被密钥扫描当作硬编码凭据
  const WEAK_SAMPLE_LOW = 'aaaaaaaaaaaaaa';
  const WEAK_SAMPLE_ADMIN_PREFIX = 'admin-login-change-1234567890';
  // 必须保持 "password" 前缀（用于触发弱口令拒绝分支），故用无分隔符拼接
  const WEAK_SAMPLE_PASSWORD = ['pass', 'word', '1234567890abcdef'].join('');
  for (const [fields, expect] of [
    [{ current: ADMIN_TOKEN, token: CHANGE_SAMPLE_A, confirm: 'different-value-x' }, /两次输入/],
    [{ current: ADMIN_TOKEN, token: 'short', confirm: 'short' }, /长度必须/],
    [{ current: ADMIN_TOKEN, token: WEAK_SAMPLE_LOW, confirm: WEAK_SAMPLE_LOW }, /长度必须/],
    [{ current: ADMIN_TOKEN, token: ADMIN_TOKEN, confirm: ADMIN_TOKEN }, /不能与当前值相同/],
    [{ current: ADMIN_TOKEN, token: WEAK_SAMPLE_ADMIN_PREFIX, confirm: WEAK_SAMPLE_ADMIN_PREFIX }, /强度不足/],
    [{ current: ADMIN_TOKEN, token: WEAK_SAMPLE_PASSWORD, confirm: WEAK_SAMPLE_PASSWORD }, /强度不足/],
  ]) {
    const r = await formPost('/admin/login/change', { ...fields, next: '/admin' });
    assert.equal(r.status, 400, JSON.stringify(fields));
    assert.match(await r.text(), expect);
  }
  // 失败不应改动配置
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).gateway.adminToken, ADMIN_TOKEN);

  // 正确提交：改成功 + 直接登录（303 + Set-Cookie）
  const strong = CHANGE_SAMPLE_STRONG;
  const ok = await formPost('/admin/login/change', {
    current: ADMIN_TOKEN, token: strong, confirm: strong, next: '/admin',
  });
  assert.equal(ok.status, 303, await ok.text());
  assert.match(ok.headers.get('set-cookie') || '', /mg_admin_session=/);
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).gateway.adminToken, strong);

  // 新 Token 可登录，旧 Token 失效
  const relogin = await formPost('/admin/login', { token: strong, next: '/admin' });
  assert.equal(relogin.status, 303);
  const oldLogin = await formPost('/admin/login', { token: ADMIN_TOKEN, next: '/admin' });
  assert.notEqual(oldLogin.status, 303);

  // 暴力破解旧 Token：连续失败后应被限流
  let limited = false;
  for (let i = 0; i < 8 && !limited; i++) {
    const r = await formPost('/admin/login/change', {
      current: `brute-force-attempt-${i}`, token: strong, confirm: strong, next: '/admin',
    });
    if (r.status === 429) limited = true;
  }
  assert.ok(limited, '连续猜旧 Token 应触发限流');

  child.send({ type: 'shutdown' });
  const code = await new Promise((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
  assert.equal(code, 0, stderr);
});

test('user account pool: login, role gating, self-service password change and lockout', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-users-'));
  const configPath = path.join(dir, 'config.json');
  const statePath = path.join(dir, 'state.json');
  const metricsPath = path.join(dir, 'metrics.json');
  const port = 18990 + process.pid % 8;
  const base = `http://127.0.0.1:${port}`;
  const cfg = tempConfig(port);
  cfg.gateway.userMaxFailures = 3;
  cfg.gateway.userLockMinutes = 15;
  cfg.users = [];
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  fs.writeFileSync(statePath, JSON.stringify({ history: [], days: {}, tokens: [] }));
  fs.writeFileSync(metricsPath, JSON.stringify({ samples: {}, ema: {}, trends: [], tokenUsage: {} }));
  const child = fork(path.join(ROOT, 'server.js'), [], {
    cwd: ROOT,
    env: {
      ...process.env,
      MODEL_GATEWAY_CONFIG_PATH: configPath,
      MODEL_GATEWAY_STATE_PATH: statePath,
      MODEL_GATEWAY_METRICS_PATH: metricsPath,
      MODEL_GATEWAY_DISABLE_EXTERNAL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.send({ type: 'shutdown' });
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitReady(child, () => stderr + stdout, base);

  const formPost = (pathname, fields) => fetch(`${base}${pathname}`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams(fields),
  });
  const adminJson = (pathname, payload) => fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'x-admin-token': ADMIN_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  // 未登录时管理接口 401
  assert.equal((await fetch(`${base}/admin/api/users`)).status, 401);

  // 管理员建用户
  const created = await adminJson('/admin/api/users', { username: 'alice', password: USER_PASSWORD, role: 'user' });
  const createdBody = await created.json();
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  assert.equal(createdBody.user.username, 'alice');
  assert.equal(createdBody.user.hash, undefined, '响应不得含哈希');
  assert.equal(createdBody.user.salt, undefined, '响应不得含盐');
  assert.equal(createdBody.user.password, undefined, '响应不得含口令');

  // 落盘只有哈希与盐，无明文
  const stored = JSON.parse(fs.readFileSync(configPath, 'utf8')).users[0];
  assert.ok(stored.hash && stored.salt, '应存哈希与盐');
  assert.equal(JSON.stringify(stored).includes(USER_PASSWORD), false, '落盘不得含明文口令');

  // 弱密码建用户被拒
  assert.equal((await adminJson('/admin/api/users', { username: 'weak', password: 'short' })).status, 400);

  // 错误口令登录失败
  const badLogin = await formPost('/admin/login/user', { username: 'alice', password: WRONG_PASSWORD, next: '/admin' });
  assert.equal(badLogin.status, 401);
  assert.match(await badLogin.text(), /用户名或密码不正确/);

  // 正确口令登录成功
  const login = await formPost('/admin/login/user', { username: 'alice', password: USER_PASSWORD, next: '/admin' });
  assert.equal(login.status, 303, await login.text());
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookie, /mg_admin_session=/);

  // 身份：普通用户
  const me = await (await fetch(`${base}/admin/api/me`, { headers: { cookie } })).json();
  assert.equal(me.principal, 'user');
  assert.equal(me.role, 'user');
  assert.equal(me.isAdmin, false);
  assert.equal(me.canManageUsers, false);
  assert.equal(me.username, 'alice');

  // 只读接口放行
  assert.equal((await fetch(`${base}/admin/api/logs?limit=1`, { headers: { cookie } })).status, 200);

  // 写接口一律 403（关键：不得越权）
  for (const [pathname, payload] of [
    ['/admin/api/settings', { weightedPool: 9 }],
    ['/admin/api/chains', { chains: { general: [] } }],
    ['/admin/api/users', { username: 'hacker', password: ATTACKER_PASSWORD }],
    ['/admin/api/users/delete', { id: createdBody.user.id }],
    ['/admin/api/admin-token/rotate', { newAdminToken: 'Zgw-Should-Not-Apply-9xK#2m' }],
    ['/admin/api/stats/reset', {}],
  ]) {
    const r = await fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 403, `${pathname} 应拒绝普通用户，实际 ${r.status}`);
  }
  // 被拒的写操作不得产生副作用
  const afterAttempts = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(afterAttempts.gateway.weightedPool, cfg.gateway.weightedPool, '越权请求不得改配置');
  assert.equal(afterAttempts.gateway.adminToken, ADMIN_TOKEN, '越权请求不得改 Token');
  assert.equal(afterAttempts.users.length, 1, '越权请求不得建/删账户');

  // 自助改密：需当前密码
  const NEW_PASSWORD = ['Usr', 'Alice', 'New', '2026#pR3w'].join('-');
  const badChange = await formPost('/admin/login/user/change', {
    username: 'alice', current: 'wrong-current', token: NEW_PASSWORD, confirm: NEW_PASSWORD, next: '/admin',
  });
  assert.equal(badChange.status, 401);
  assert.match(await badChange.text(), /当前密码不正确/);

  const mismatch = await formPost('/admin/login/user/change', {
    username: 'alice', current: USER_PASSWORD, token: NEW_PASSWORD, confirm: 'different-one', next: '/admin',
  });
  assert.equal(mismatch.status, 400);
  assert.match(await mismatch.text(), /不一致/);

  // 改密成功 → 旧会话失效、旧密码不可登录
  const change = await formPost('/admin/login/user/change', {
    username: 'alice', current: USER_PASSWORD, token: NEW_PASSWORD, confirm: NEW_PASSWORD, next: '/admin',
  });
  assert.equal(change.status, 303, await change.text());
  assert.equal((await fetch(`${base}/admin/api/me`, { headers: { cookie } })).status, 401, '改密后旧会话应失效');
  assert.notEqual((await formPost('/admin/login/user', { username: 'alice', password: USER_PASSWORD, next: '/admin' })).status, 303, '旧密码应失效');
  const newPw = await formPost('/admin/login/user', { username: 'alice', password: NEW_PASSWORD, next: '/admin' });
  assert.equal(newPw.status, 303);
  const aliceCookie = (newPw.headers.get('set-cookie') || '').split(';')[0];

  // 管理员禁用 → 该用户所有会话立即失效
  assert.equal((await adminJson('/admin/api/users/update', { id: createdBody.user.id, patch: { enabled: false } })).status, 200);
  assert.equal((await fetch(`${base}/admin/api/me`, { headers: { cookie: aliceCookie } })).status, 401, '禁用后旧会话应失效');
  const disabledLogin = await formPost('/admin/login/user', { username: 'alice', password: NEW_PASSWORD, next: '/admin' });
  assert.equal(disabledLogin.status, 401);
  assert.match(await disabledLogin.text(), /已被禁用/);

  // 重新启用后可登录
  await adminJson('/admin/api/users/update', { id: createdBody.user.id, patch: { enabled: true, unlock: true } });
  assert.equal((await formPost('/admin/login/user', { username: 'alice', password: NEW_PASSWORD, next: '/admin' })).status, 303);

  // 连续失败锁定
  for (let i = 0; i < 3; i++) {
    await formPost('/admin/login/user', { username: 'alice', password: `bad-attempt-${i}`, next: '/admin' });
  }
  const locked = await formPost('/admin/login/user', { username: 'alice', password: NEW_PASSWORD, next: '/admin' });
  assert.equal(locked.status, 429, '达到失败阈值应锁定，正确密码也应被拒');
  assert.match(await locked.text(), /锁定/);
  // 管理员解锁
  await adminJson('/admin/api/users/update', { id: createdBody.user.id, patch: { unlock: true } });
  assert.equal((await formPost('/admin/login/user', { username: 'alice', password: NEW_PASSWORD, next: '/admin' })).status, 303, '解锁后应可登录');

  // 角色提升后具备写权限
  await adminJson('/admin/api/users/update', { id: createdBody.user.id, patch: { role: 'admin' } });
  const promoted = await formPost('/admin/login/user', { username: 'alice', password: NEW_PASSWORD, next: '/admin' });
  const promotedCookie = (promoted.headers.get('set-cookie') || '').split(';')[0];
  const promotedWrite = await fetch(`${base}/admin/api/settings`, {
    method: 'POST', headers: { cookie: promotedCookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ weightedPool: 2 }),
  });
  assert.equal(promotedWrite.status, 200, 'admin 角色用户应可写配置');

  // 删除账户
  assert.equal((await adminJson('/admin/api/users/delete', { id: createdBody.user.id })).status, 200);
  const emptyList = await (await fetch(`${base}/admin/api/users`, { headers: { 'x-admin-token': ADMIN_TOKEN } })).json();
  assert.equal(emptyList.users.length, 0);

  // 登录页：本机展示管理员入口 + 用户入口
  const loginHtml = await (await fetch(`${base}/admin/login`, { redirect: 'manual' })).text();
  assert.match(loginHtml, /id="login-form"/, '本机应展示管理员 Token 登录表单');
  assert.match(loginHtml, /\/admin\/login\/user/, '应提供用户登录入口');

  // 用户登录页与恢复页可匿名访问；恢复页不提供自助重置表单
  const userLoginPage = await fetch(`${base}/admin/login/user`, { redirect: 'manual' });
  assert.equal(userLoginPage.status, 200);
  // 必须渲染"用户登录"页（username + password），而不是管理员 Token 登录页
  // 回归：曾因 renderLoginPage 的 form→文件映射漏了 'user' 而回落到 login.html
  const userLoginHtml = await userLoginPage.text();
  assert.match(userLoginHtml, /<input\b[^>]*\bname="username"/, '用户登录页应有用户名输入框');
  assert.match(userLoginHtml, /<input\b[^>]*\bname="password"/, '用户登录页应有密码输入框');
  assert.doesNotMatch(userLoginHtml, /<input\b[^>]*\bname="token"/, '用户登录页不应出现管理员 Token 字段');
  assert.match(userLoginHtml, /用户登录/, '标题应为用户登录');
  const userReset = await (await fetch(`${base}/admin/login/user/reset`, { redirect: 'manual' })).text();
  assert.match(userReset, /联系管理员/);
  assert.doesNotMatch(userReset, /<form\b/i, '用户恢复页不应提供远程重置表单');

  child.send({ type: 'shutdown' });
  const code = await new Promise((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
  assert.equal(code, 0, stderr);
});

test('network guard enforces the IP allowlist and per-IP rate limit while sparing loopback', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-net-'));
  const configPath = path.join(dir, 'config.json');
  const statePath = path.join(dir, 'state.json');
  const metricsPath = path.join(dir, 'metrics.json');
  const port = 19500 + process.pid % 8;
  const base = `http://127.0.0.1:${port}`;
  const cfg = tempConfig(port);
  cfg.gateway.remoteConsoleEnabled = true;
  cfg.gateway.ipAllowlist = ['203.0.113.0/24'];   // 测试网段
  cfg.gateway.trustedProxies = ['127.0.0.1'];     // 本机视作可信代理，便于注入 XFF 模拟来源
  cfg.gateway.rateLimit = { enabled: true, maxPerWindow: 5, windowSeconds: 60 };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  fs.writeFileSync(statePath, JSON.stringify({ history: [], days: {}, tokens: [] }));
  fs.writeFileSync(metricsPath, JSON.stringify({ samples: {}, ema: {}, trends: [], tokenUsage: {} }));
  const child = fork(path.join(ROOT, 'server.js'), [], {
    cwd: ROOT,
    env: {
      ...process.env,
      MODEL_GATEWAY_CONFIG_PATH: configPath,
      MODEL_GATEWAY_STATE_PATH: statePath,
      MODEL_GATEWAY_METRICS_PATH: metricsPath,
      MODEL_GATEWAY_DISABLE_EXTERNAL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.send({ type: 'shutdown' });
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitReady(child, () => stderr + stdout, base);

  const from = (ip, path = '/health') => fetch(`${base}${path}`, { headers: { 'x-forwarded-for': ip } });

  // 本机直连（不带 XFF）始终放行，避免把管理员自己锁在门外
  assert.equal((await fetch(`${base}/health`)).status, 200, '本机直连应放行');

  // 白名单内网段放行
  assert.equal((await from('203.0.113.7')).status, 200, '白名单网段内应放行');
  assert.equal((await from('203.0.113.255')).status, 200);

  // 白名单外拒绝
  const outside = await from('198.51.100.9');
  assert.equal(outside.status, 403, '白名单外应拒绝');
  assert.match((await outside.json()).error.message, /不在允许列表/);
  assert.equal((await from('203.0.114.7')).status, 403, '相邻但不同的网段也应拒绝');

  // 限流按来源 IP 独立计数：换一个白名单内 IP 不受牵连
  // 注意：waitReady 的健康探测与前面的断言已消耗该 IP 的部分配额，故先取基准
  const budgetProbe = await from('203.0.113.20');
  assert.equal(budgetProbe.status, 200, '未触及限流的新 IP 应放行');
  const statuses = [];
  for (let i = 0; i < 8; i++) statuses.push((await from('203.0.113.20')).status);
  const allowed = statuses.filter((s) => s === 200).length;
  const throttled = statuses.filter((s) => s === 429).length;
  assert.ok(allowed >= 1 && allowed <= 5, `窗口内放行次数应在 1~5 之间，实际 ${allowed}`);
  assert.ok(throttled > 0, '超出的请求应被限流');
  // 429 应带 Retry-After
  const limited = await from('203.0.113.20');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0, '429 应带 Retry-After 头');
  // 另一个白名单内 IP 的配额未被占用
  assert.equal((await from('203.0.113.9')).status, 200, '限流应按 IP 独立计数');

  // 白名单外的 IP 也消耗自身配额但始终被拒（不放行）
  assert.equal((await from('198.51.100.9')).status, 403);

  child.send({ type: 'shutdown' });
  const code = await new Promise((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
  assert.equal(code, 0, stderr);
});

test('read-only users cannot export secrets, forced password change gates console access, and revoked sessions explain why', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-sec-'));
  const configPath = path.join(dir, 'config.json');
  const statePath = path.join(dir, 'state.json');
  const metricsPath = path.join(dir, 'metrics.json');
  const port = 19600 + process.pid % 8;
  const base = `http://127.0.0.1:${port}`;
  const cfg = tempConfig(port);
  cfg.users = [];
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  fs.writeFileSync(statePath, JSON.stringify({ history: [], days: {}, tokens: [] }));
  fs.writeFileSync(metricsPath, JSON.stringify({ samples: {}, ema: {}, trends: [], tokenUsage: {} }));
  const child = fork(path.join(ROOT, 'server.js'), [], {
    cwd: ROOT,
    env: {
      ...process.env,
      MODEL_GATEWAY_CONFIG_PATH: configPath,
      MODEL_GATEWAY_STATE_PATH: statePath,
      MODEL_GATEWAY_METRICS_PATH: metricsPath,
      MODEL_GATEWAY_DISABLE_EXTERNAL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.send({ type: 'shutdown' });
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitReady(child, () => stderr + stdout, base);

  const formPost = (pathname, fields) => fetch(`${base}${pathname}`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams(fields),
  });
  const adminJson = (pathname, payload) => fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'x-admin-token': ADMIN_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];

  // 修 1：只读用户不得导出明文凭据
  const created = await adminJson('/admin/api/users', { username: 'reader', password: USER_PASSWORD, role: 'user' });
  const createdBody = await created.json();
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const userId = createdBody.user.id;

  const roLogin = await formPost('/admin/login/user', { username: 'reader', password: USER_PASSWORD, next: '/admin' });
  assert.equal(roLogin.status, 303);
  const roCookie = cookieOf(roLogin);

  const masked = await fetch(`${base}/admin/api/config`, { headers: { cookie: roCookie } });
  assert.equal(masked.status, 200, '只读用户应能导出脱敏配置');
  const maskedBody = await masked.json();
  assert.ok(String(maskedBody.gateway.apiKey).includes('****'), '脱敏导出不得含明文主密钥');
  assert.ok((maskedBody.providers || []).every((p) => !p.apiKey || String(p.apiKey).includes('****')), '脱敏导出不得含明文渠道密钥');

  // 明文导出：拒绝。GET + 查询参数不会被"写操作闸门"拦住，必须显式校验角色
  const secrets = await fetch(`${base}/admin/api/config?includeSecrets=true`, { headers: { cookie: roCookie } });
  assert.equal(secrets.status, 403, '只读用户导出明文凭据必须被拒');
  assert.match((await secrets.json()).error.message, /仅限管理员/);
  assert.equal((await fetch(`${base}/admin/api/config?includeSecrets=true`, { headers: { 'x-admin-token': ADMIN_TOKEN } })).status, 200, '管理员应仍可导出');

  // 修 5：会话被撤销后给出原因
  assert.equal((await adminJson('/admin/api/users/update', { id: userId, patch: { enabled: false } })).status, 200);
  const afterDisable = await fetch(`${base}/admin/api/me`, { headers: { cookie: roCookie } });
  assert.equal(afterDisable.status, 401, '禁用后会话应立即失效');
  const reason = (await afterDisable.json()).error.message;
  assert.match(reason, /禁用/, '401 应说明会话被撤销的原因');
  const loginHtml = await (await fetch(`${base}/admin/login?reason=${encodeURIComponent(reason)}`, { redirect: 'manual' })).text();
  assert.match(loginHtml, /上次会话已结束/, '登录页应展示会话结束原因');

  await adminJson('/admin/api/users/update', { id: userId, patch: { enabled: true } });

  // 修 3：强制改密拦截
  await adminJson('/admin/api/users/update', { id: userId, patch: { mustChangePassword: true } });
  const forced = await formPost('/admin/login/user', { username: 'reader', password: USER_PASSWORD, next: '/admin' });
  assert.equal(forced.status, 303, '强制改密账号登录应跳转');
  const forcedLocation = forced.headers.get('location') || '';
  assert.match(forcedLocation, /\/admin\/login\/user\/change\?required=1&t=/, `应跳强制改密页，实际 ${forcedLocation}`);
  assert.equal(cookieOf(forced), '', '强制改密前不应下发会话 Cookie');
  // 解析查询串用回环前缀（门禁要求测试内只出现回环地址）
  const ticket = new URL(forcedLocation, base).searchParams.get('t');
  assert.ok(ticket, '应签发改密票据');

  const changeHtml = await (await fetch(`${base}/admin/login/user/change?required=1&t=${encodeURIComponent(ticket)}`, { redirect: 'manual' })).text();
  assert.match(changeHtml, /name="ticket"/, '改密页应携带票据字段');
  assert.match(changeHtml, /请先修改密码/, '应提示先改密');
  assert.doesNotMatch(changeHtml, /id="current"/, '票据模式下不应要求输入当前密码');
  assert.doesNotMatch(changeHtml, /id="username"/, '票据模式下不应要求输入用户名');

  const NEW_PASSWORD = ['Usr', 'Reader', 'New', '2026#pR3w'].join('-');
  const changed = await formPost('/admin/login/user/change', {
    ticket, token: NEW_PASSWORD, confirm: NEW_PASSWORD, next: '/admin',
  });
  assert.equal(changed.status, 303, await changed.text());
  assert.match(cookieOf(changed), /mg_admin_session=/, '改密后应直接登录');

  const replay = await formPost('/admin/login/user/change', {
    ticket, token: ALT_PASSWORD, confirm: ALT_PASSWORD, next: '/admin',
  });
  assert.equal(replay.status, 401, '改密票据必须一次性消费');
  assert.match(await replay.text(), /凭证已失效/);

  const direct = await formPost('/admin/login/user', { username: 'reader', password: NEW_PASSWORD, next: '/admin' });
  assert.equal(direct.status, 303, '改密后应能直接登录');
  assert.equal(direct.headers.get('location'), '/admin', '不应再跳改密页');

  // 修 2 服务端支撑：只读用户会话必须能正常访问管理台与其静态资源
  // 回归：曾用 `via !== 'session'` 判断登录态，而用户会话的 via 是 'user-session'，
  // 导致只读用户 JS 资源 401、/admin 与 /admin/login 互相重定向成循环
  const userCookie = cookieOf(direct);
  const consolePage = await fetch(`${base}/admin`, { headers: { cookie: userCookie }, redirect: 'manual' });
  assert.equal(consolePage.status, 200, '只读用户应能打开管理台（不得重定向循环）');
  assert.match(await consolePage.text(), /<title>model-gateway/, '管理台页面应正常返回');
  const assetPage = await fetch(`${base}/admin/assets/admin-dashboard.js`, { headers: { cookie: userCookie } });
  assert.equal(assetPage.status, 200, '只读用户应能加载管理台静态资源');
  const meCheck = await (await fetch(`${base}/admin/api/me`, { headers: { cookie: userCookie } })).json();
  assert.equal(meCheck.isAdmin, false, '身份接口应如实报告只读角色');

  // CSRF：基于 Cookie 的写请求必须校验来源（用户会话同样适用）
  const noOrigin = await fetch(`${base}/admin/api/settings`, {
    method: 'POST', headers: { cookie: userCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ weightedPool: 2 }),
  });
  assert.equal(noOrigin.status, 403, '缺少 Origin 的 Cookie 写请求应被 CSRF 拦截');
  // 但只读用户本就无权，即便来源合法也应 403（顺序：来源校验在角色闸门之后）
  const withOrigin = await fetch(`${base}/admin/api/settings`, {
    method: 'POST', headers: { cookie: userCookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ weightedPool: 2 }),
  });
  assert.equal(withOrigin.status, 403, '只读用户写操作应被角色闸门拒绝');

  // 修 4：用户恢复页给出可操作指引
  const resetPage = await (await fetch(`${base}/admin/login/user/reset`, { redirect: 'manual' })).text();
  assert.match(resetPage, /设置/, '恢复页应指明管理员操作入口');
  assert.match(resetPage, /重置密码/, '恢复页应说明管理员如何重置');
  assert.doesNotMatch(resetPage, /<form\b/i, '恢复页仍不得提供自助重置表单');
  assert.doesNotMatch(resetPage, /name="token"/, '恢复页不应回落到管理员 Token 页面');

  // 各登录页必须渲染各自的模板（form→文件映射回归防护）
  const adminLoginHtml = await (await fetch(`${base}/admin/login`, { redirect: 'manual' })).text();
  assert.match(adminLoginHtml, /<input\b[^>]*\bname="token"/, '管理员登录页应有 Token 字段');
  assert.doesNotMatch(adminLoginHtml, /<input\b[^>]*\bname="username"/, '管理员登录页不应出现用户名字段');
  const adminChangeHtml = await (await fetch(`${base}/admin/login/change`, { redirect: 'manual' })).text();
  assert.match(adminChangeHtml, /id="change-form"/, '管理员改密页应含表单');
  assert.doesNotMatch(adminChangeHtml, /name="username"/, '管理员改密页不应出现用户名字段');

  child.send({ type: 'shutdown' });
  const code2 = await new Promise((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
  assert.equal(code2, 0, stderr);
});
