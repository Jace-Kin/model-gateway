const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, 'public/admin.html'), 'utf8');
const coreSource = fs.readFileSync(path.join(__dirname, 'public/assets/admin-core.js'), 'utf8');
const catalogSource = fs.readFileSync(path.join(__dirname, 'public/assets/admin-catalog.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(__dirname, 'public/assets/admin-dashboard.js'), 'utf8');
const bootSource = fs.readFileSync(path.join(__dirname, 'public/assets/admin-boot.js'), 'utf8');
const renderSource = catalogSource.slice(catalogSource.indexOf('function catalogReleaseTime'));
const jumpSource = coreSource.slice(coreSource.indexOf('function openRecentModels()'), coreSource.indexOf('// 最近上架只消费'));

function boot(catalog = [], newModels = [], controls = {}) {
  const nodes = {};
  const $ = (id) => nodes[id] ||= { value: '', checked: false, textContent: '', innerHTML: '' };
  for (const [id, props] of Object.entries(controls)) Object.assign($(id), props);
  const ctx = vm.createContext({ $, LAST: { newModels }, CATALOG: catalog, CATALOG_PAGE: 1,
    CATALOG_PAGE_SIZE: 100, esc: String, fmtTokens: String, switchPage: (name) => { ctx.page = name; } });
  vm.runInContext(renderSource + '\n' + jumpSource, ctx);
  const render = () => vm.runInContext('renderCatalog()', ctx);
  render();
  return { ctx, $, render, body: () => $('#catalog tbody').innerHTML };
}
function model(provider, id, extra = {}) {
  return { provider, id, qualified: `${provider}/${id}`, displayName: provider, type: 'chat', tags: [], ...extra };
}
const catalog = [model('a', 'nested/new', { free: true, vision: true }), model('b', 'nested/new'),
  model('a', 'synced-old', { isNew: true, releasedAt: '2026-09-17' }), model('b', 'other-new')];
const launches = [{ provider: 'a', model: 'nested/new', ts: 1 }, { provider: 'b', model: 'other-new', ts: 2 }];

test('recent checkbox and dashboard button use delegated actions', () => {
  assert.match(html, /id="cat_recent"[^>]*data-catalog-filter/);
  assert.match(html, /data-action="open-recent-models"[^>]*>查看模型库/);
  assert.doesNotMatch(html, /id="cat_recent"[^>]*onchange=/);
  assert.match(bootSource, /\[data-catalog-filter\]/);
  assert.match(bootSource, /'open-recent-models':/);
});
test('recent results and NEW badges use exact provider/model identity, not sync flags', () => {
  const app = boot(catalog, launches, { '#cat_recent': { checked: true } });
  assert.match(app.body(), /a\/nested\/new/);
  assert.match(app.body(), /b\/other-new/);
  assert.doesNotMatch(app.body(), /b\/nested\/new|synced-old/);
  assert.equal((app.body().match(/>NEW<\/span>/g) || []).length, 2);
});
test('unchecking restores all models; recent combines with other filters', () => {
  const app = boot(catalog, launches, { '#cat_recent': { checked: true }, '#cat_free': { checked: true }, '#cat_vision': { checked: true } });
  assert.match(app.body(), /a\/nested\/new/);
  assert.doesNotMatch(app.body(), /b\/other-new/);
  app.$('#cat_prov').value = 'b'; app.render();
  assert.match(app.body(), /无匹配模型/);
  app.$('#cat_prov').value = '';
  for (const id of ['#cat_recent', '#cat_free', '#cat_vision']) app.$(id).checked = false;
  app.render();
  assert.equal((app.body().match(/<tr>/g) || []).length, 4);
});
test('empty and not-yet-loaded launch state never falls back to sync flags', () => {
  const app = boot(catalog, [], { '#cat_recent': { checked: true } });
  assert.match(app.body(), /无匹配模型/);
  app.ctx.LAST = null; app.render();
  assert.match(app.body(), /无匹配模型/);
  app.ctx.LAST = { newModels: launches }; app.render();
  assert.match(app.body(), /a\/nested\/new/);
});
test('dashboard jump clears previous filters and selects first recent page', () => {
  const app = boot(catalog, launches);
  for (const id of ['#cat_q', '#cat_type', '#cat_prov']) app.$(id).value = 'stale';
  app.$('#cat_free').checked = app.$('#cat_vision').checked = true;
  app.ctx.CATALOG_PAGE = 8;
  vm.runInContext('openRecentModels()', app.ctx);
  assert.equal(app.ctx.page, 'models');
  assert.equal(app.ctx.CATALOG_PAGE, 1);
  assert.equal(app.$('#cat_recent').checked, true);
  for (const id of ['#cat_q', '#cat_type', '#cat_prov']) assert.equal(app.$(id).value, '');
  assert.equal(app.$('#cat_free').checked, false);
  assert.equal(app.$('#cat_vision').checked, false);
  app.render();
  assert.equal((app.body().match(/<tr>/g) || []).length, 2);
});
test('launch state refresh re-renders an active catalog, including initial loading race', () => {
  assert.match(dashboardSource, /function renderNewModels\(s\)[\s\S]*renderCatalog\(\);/);
});
