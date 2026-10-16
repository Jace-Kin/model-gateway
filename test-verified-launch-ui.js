'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, 'public/assets/admin-dashboard.js'), 'utf8');
function render(s) {
  const nodes = {};
  const context = vm.createContext({ s, Date, esc: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'), $: id => nodes[id] ||= { style: {}, innerHTML: '' } });
  const start = html.indexOf('function renderNewModels(s)');
  const end = html.indexOf('// ---- 时钟', start) >= 0 ? html.indexOf('// ---- 时钟', start) : html.length;
  vm.runInContext(html.slice(start, end) + '\nrenderNewModels(s);', context);
  return nodes['#st_newmodels'].innerHTML;
}
test('only verified newModels render; unverified directory records never become NEW tags', () => {
  const text = render({ newModels: [{ model: 'verified/model', provider: 'openrouter', ts: Date.now(), launchedAt: new Date().toISOString() }], directoryModels: [{ model: 'unverified/model', provider: 'zenmux', ts: Date.now(), createdAt: new Date().toISOString() }], launchProviders: [{ provider: 'openrouter', dateVerified: true, status: 'ok' }, { provider: 'zenmux', dateVerified: false, status: 'error' }] });
  assert.ok(text.includes('verified/model'));
  assert.ok(!text.includes('unverified/model'));
  assert.ok(!text.includes('上线时间待核实'));
  assert.ok(!text.includes('<section'));
  assert.ok(text.includes('1 个渠道'));
});
test('empty verified result is not proof of no launches across all channels', () => {
  const text = render({ newModels: [], directoryModels: [{ model: 'hidden/model' }], launchProviders: [{ status: 'error', dateVerified: false }] });
  assert.ok(text.includes('暂无可展示'));
  assert.ok(text.includes('不代表没有新模型'));
  assert.ok(!text.includes('hidden/model'));
});
test('Zenmux publish date renders as a compact NEW chip with source label', () => {
  const text = render({ newModels: [{ model: 'vendor/new-model', provider: 'zenmux', ts: Date.now(), launchedAt: '2026-09-16', datePrecision: 'day', dateBasis: 'supplier_publish_time' }], launchProviders: [{ provider: 'zenmux', dateVerified: true, status: 'ok' }] });
  assert.ok(text.includes('NEW'));
  assert.ok(text.includes('vendor/new-model'));
  assert.ok(text.includes('2026-09-16'));
  assert.ok(text.includes('供应商公布日期'));
  assert.ok(!text.includes('官方上线日期'));
  assert.ok(!text.includes('待核实'));
  assert.ok(!text.includes('<section'));
});
test('free badge uses the same provider and exact model identity only', () => {
  const providers = [
    { name: 'free-channel', models: [{ id: 'same/model', free: true }] },
    { name: 'paid-channel', models: [{ id: 'same/model', free: false }] }
  ];
  const entry = provider => ({ model: 'same/model', provider, ts: Date.now(), launchedAt: '2026-09-17' });
  assert.match(render({ providers, newModels: [entry('free-channel')] }), />免费<\/span>/);
  assert.doesNotMatch(render({ providers, newModels: [entry('paid-channel')] }), />免费<\/span>/);
  assert.doesNotMatch(render({ providers, newModels: [entry('unknown-channel')] }), />免费<\/span>/);
  assert.doesNotMatch(render({ newModels: [entry('free-channel')] }), />免费<\/span>/);
  assert.doesNotMatch(render({ providers, newModels: [{ ...entry('free-channel'), model: 'same/model:free' }] }), />免费<\/span>/);
});

test('announcement with day precision does not invent elapsed hours', () => {
  const text = render({ newModels: [{ model: 'new', provider: 'x', ts: Date.now(), launchedAt: '2026-09-17', datePrecision: 'day' }] });
  assert.ok(text.includes('官方上线日期'));
  assert.ok(!text.includes('24 小时内'));
});
