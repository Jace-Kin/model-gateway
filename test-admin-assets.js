'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = __dirname;
const html = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
const assetsDir = path.join(root, 'public/assets');
const assetNames = [
  'admin.css',
  'admin-core.js',
  'admin-runtime.js',
  'admin-dashboard.js',
  'admin-providers.js',
  'admin-catalog.js',
  'admin-tokens-logs.js',
  'admin-routing.js',
  'admin-settings-playground.js',
  'admin-promotions.js',
  'admin-boot.js',
];
const assets = Object.fromEntries(assetNames.map((name) => [name, fs.readFileSync(path.join(assetsDir, name), 'utf8')]));
const javascript = assetNames.filter((name) => name.endsWith('.js')).map((name) => assets[name]).join('\n');

function assertClassicScriptsParse() {
  for (const [name, source] of Object.entries(assets)) {
    if (name.endsWith('.css')) continue;
    assert.doesNotThrow(() => new vm.Script(source, { filename: name }));
  }
}

test('admin shell contains no inline script or style blocks', () => {
  assert.doesNotMatch(html, /<style(?:\s[^>]*)?>/i);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.match(html, /<link rel="stylesheet" href="\/admin\/assets\/admin\.css">/);
  assertClassicScriptsParse();
});

test('classic script order is explicit and dependency-safe', () => {
  const scripts = [...html.matchAll(/<script\s+src="([^"]+)"><\/script>/g)].map((match) => match[1]);
  assert.deepEqual(scripts, [
    '/admin/assets/admin-core.js',
    '/admin/assets/admin-runtime.js',
    '/admin/assets/admin-dashboard.js',
    '/admin/assets/admin-providers.js',
    '/admin/assets/admin-catalog.js',
    '/admin/assets/admin-tokens-logs.js',
    '/admin/assets/admin-routing.js',
    '/admin/assets/admin-settings-playground.js',
    '/admin/assets/admin-promotions.js',
    '/admin/assets/admin-boot.js',
  ]);
  assert.doesNotMatch(javascript, /\bimport\s|\bexport\s|type=["']module["']/);
});

test('every admin script referenced by html is registered in server static routes', () => {
  const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  // ADMIN_ASSET_FILES 条目形如 ['/admin/assets/xxx.js', { file: ... }]：提取其中登记的资源路径
  const assetRoutes = new Set([...serverSource.matchAll(/\/admin\/assets\/[A-Za-z0-9._-]+/g)].map((m) => m[0]));
  const scripts = [...html.matchAll(/<script\s+src="([^"]+)"><\/script>/g)].map((match) => match[1]);
  for (const src of scripts) {
    assert.ok(assetRoutes.has(src), `${src} 未在 server.js ADMIN_ASSET_FILES 中登记，浏览器将 404`);
  }
});

test('testable core remains isolated in the external core asset', () => {
  const core = assets['admin-core.js'];
  const coreMatch = core.match(/\/\/ ---- TESTABLE CORE START ----([\s\S]*?)\/\/ ---- TESTABLE CORE END ----/);
  assert.ok(coreMatch, 'admin-core.js must expose a testable pure-core block');
  const context = vm.createContext({ URL, AbortController, setTimeout, clearTimeout, window: { sessionStorage: { removeItem() {} }, localStorage: { removeItem() {} } } });
  vm.runInContext(`${coreMatch[1]}\nthis.testApi = { esc, safeHttpUrl, sanitizeUiState, applyProviderKeys, buildTouchedKeyPatch, buildSettingsDirtyPayload, clearLegacyAdminTokens, parseJsonResponse, assertMutationOk, SseBuffer, parseSseBlock };`, context);
  assert.equal(context.testApi.safeHttpUrl('data:text/html,bad'), '');
  assert.equal(context.testApi.applyProviderKeys({}, true, '').keys.length, 0);
  assert.equal(context.testApi.parseSseBlock('data: [DONE]').done, true);
});

test('external pure-core keeps escaping, key redaction, dirty payload, and SSE contracts', async () => {
  const coreMatch = assets['admin-core.js'].match(/\/\/ ---- TESTABLE CORE START ----([\s\S]*?)\/\/ ---- TESTABLE CORE END ----/);
  const context = vm.createContext({ URL, AbortController, setTimeout, clearTimeout, window: { sessionStorage: { removeItem() {} }, localStorage: { removeItem() {} } } });
  vm.runInContext(`${coreMatch[1]}\nthis.core = { esc, safeHttpUrl, sanitizeUiState, applyProviderKeys, buildTouchedKeyPatch, buildSettingsDirtyPayload, parseJsonResponse, assertMutationOk, SseBuffer, parseSseBlock };`, context);
  const core = context.core;
  const attack = `"><img src=x onerror=alert(1)>&'`;
  assert.match(core.esc(attack), /&quot;&gt;&lt;img/);
  assert.equal(core.safeHttpUrl('javascript:alert(1)'), '');
  assert.equal('key' in core.sanitizeUiState({ tokens: [{ id: 't1', key: 'secret' }] }).tokens[0], false);
  assert.deepEqual(JSON.parse(JSON.stringify(core.applyProviderKeys({ name: 'p' }, true, 'a\n b ').keys)), ['a', 'b']);
  assert.deepEqual(JSON.parse(JSON.stringify(core.buildTouchedKeyPatch({ a: false, b: true }, { b: ['real'] }))), { b: ['real'] });
  assert.deepEqual(JSON.parse(JSON.stringify(core.buildSettingsDirtyPayload({ a: 1, b: 2 }, { a: 1, b: 3 }))), { b: 3 });
  await assert.rejects(() => core.parseJsonResponse({ status: 502, text: async () => '<html>bad</html>' }), /非 JSON/);
  const buffer = new core.SseBuffer();
  assert.equal(buffer.push('data: {"ok":true}\n\n').length, 1);
  assert.equal(core.parseSseBlock(buffer.push('data: [DONE]\n\n')[0]).done, true);
  assert.match(javascript, /href="\$\{esc\(releaseUrl\)\}"/);
  assert.match(assets['admin-routing.js'], /<strong>\$\{esc\(VC_TASK_NAMES\[task\] \|\| task\)\}<\/strong>/);
});

test('runtime page renders all required health domains from both endpoints', () => {
  assert.match(html, /data-page="runtime"/);
  assert.match(html, /id="page-runtime"/);
  for (const id of [
    'runtime_process', 'runtime_request', 'runtime_cache', 'runtime_replay', 'runtime_capacity',
    'runtime_sync', 'runtime_oauth', 'runtime_persistence', 'runtime_alerts',
  ]) assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  assert.match(html, /id="runtime_alerts" role="status" aria-live="polite"/);
  const runtime = assets['admin-runtime.js'];
  assert.match(runtime, /api\('\/admin\/api\/runtime'/);
  assert.match(runtime, /api\('\/admin\/api\/alerts'/);
  assert.match(runtime, /Promise\.all/);
  assert.match(runtime, /scheduleRuntimePoll\(delay = 15000\)/);
  assert.match(runtime, /if \(document\.hidden\)/);
});

test('security and delegated event contracts survive the split', () => {
  const combined = `${html}\n${javascript}`;
  assert.doesNotMatch(html, /\son(?:click|change|input)\s*=/i);
  assert.match(assets['admin-boot.js'], /document\.addEventListener\('click'/);
  assert.match(assets['admin-boot.js'], /document\.addEventListener\('change'/);
  assert.match(assets['admin-boot.js'], /document\.addEventListener\('input'/);
  assert.match(combined, /credentials: 'same-origin'/);
  assert.doesNotMatch(combined, /data-key=/);
  assert.doesNotMatch(combined, /t\.key\.slice/);
  assert.match(assets['admin-dashboard.js'], /if \(SETTINGS_DIRTY\) return;/);
  assert.match(assets['admin-core.js'], /statePollController\?\.abort\(\)/);
  assert.match(assets['admin-boot.js'], /if \(document\.hidden\) return;/);
});

test('every static data-action is covered by delegated handlers', () => {
  const actions = new Set([...html.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1]));
  const handlerBlock = assets['admin-boot.js'].match(/const ACTION_HANDLERS = \{([\s\S]*?)\n\};/)[1];
  const handlers = new Set([...handlerBlock.matchAll(/^\s*'([^']+)'\s*:/gm)].map((match) => match[1]));
  const delegatedChanges = new Set(['filter-logs', 'filter-rg-picker', 'rg-toggle-model', 'import-config', 'defaults-alias-input', 'preview-admin-token']);
  const missing = [...actions].filter((action) => !handlers.has(action) && !delegatedChanges.has(action));
  assert.deepEqual(missing, []);
});

test('every mutating data-action is listed in the read-only disable set', () => {
  // 只读模式靠 WRITE_ACTIONS 白名单禁用写控件。手工维护必然漏，
  // 这里做交叉校验：页面上任何"看起来会改状态"的动作都必须在白名单里，
  // 否则只读用户点下去会撞 403（体验缺陷）。纯导航/读取类动作不在此列。
  // 注意：部分动作由 JS 模板内联生成（如用户行的删除），不在静态 HTML 中，
  // 因此必须同时扫描 assets 脚本。
  const actions = new Set([...html.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]));
  for (const source of Object.values(assets)) {
    for (const m of source.matchAll(/data-action=\\?"([a-z-]+)/g)) actions.add(m[1]);
  }
  const dashboard = assets['admin-dashboard.js'];
  const block = dashboard.match(/const WRITE_ACTIONS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(block, 'must declare WRITE_ACTIONS so read-only users cannot mutate');
  const writeActions = new Set([...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  // 语义判定：动作名里含这些词根即视为写操作
  const mutatingRoots = /(save|create|delete|update|toggle|promote|reset|clear|revoke|regenerate|import|sync|rotate|activate|add-|test-|run-|export-config|logout|preview-admin)/;
  const expected = [...actions].filter((a) => mutatingRoots.test(a));
  const uncovered = expected.filter((a) => !writeActions.has(a));
  assert.deepEqual(uncovered, [], `以下写操作未纳入只读禁用白名单，只读用户点下去会撞 403: ${uncovered.join(', ')}`);

  // 反向：白名单里不得有全项目都不存在的动作（避免僵尸规则掩盖后续删改）
  const allActions = new Set(actions);
  for (const handler of assets['admin-boot.js'].matchAll(/'([a-z-]+)':/g)) allActions.add(handler[1]);
  const stale = [...writeActions].filter((a) => !allActions.has(a));
  assert.deepEqual(stale, [], `WRITE_ACTIONS 含项目中不存在的动作: ${stale.join(', ')}`);
});

test('responsive and accessibility rules are externalized with the runtime page', () => {
  const css = assets['admin.css'];
  assert.match(html, /<nav class="menu" aria-label="控制台主导航">/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /aria-labelledby="runtime_/);
  assert.match(html, /id="toast" role="status" aria-live="polite"/);
  assert.match(css, /@media \(max-width: 720px\)/);
  assert.match(css, /\.runtime-grid \{ grid-template-columns: 1fr; \}/);
  assert.match(css, /:focus-visible/);
});
