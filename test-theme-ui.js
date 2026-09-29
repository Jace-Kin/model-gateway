const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(require('node:path').join(__dirname, 'public/admin.html'), 'utf8');
const core = fs.readFileSync(require('node:path').join(__dirname, 'public/assets/admin-core.js'), 'utf8');
const source = core.match(/\(\(\) => \{([\s\S]*?)\}\)\(\);/)[0];

function boot({ saved = null, dark = false, blocked = false } = {}) {
  const listeners = {}, attrs = {}, root = { dataset: {} }, meta = {};
  let ready = false;
  const button = { setAttribute: (k, v) => { attrs[k] = v; }, addEventListener: (k, fn) => { listeners[k] = fn; } };
  const media = { matches: dark, addEventListener: (k, fn) => { listeners.media = fn; } };
  const storage = new Map(saved ? [['model-gateway-theme', saved]] : []);
  const document = {
    documentElement: root,
    querySelector: () => meta,
    getElementById: () => ready ? button : null,
    addEventListener: (k, fn) => { listeners[k] = fn; },
  };
  vm.runInNewContext(source, {
    document,
    window: { matchMedia: () => media, addEventListener: (k, fn) => { listeners[k] = fn; } },
    localStorage: {
      getItem: (key) => { if (blocked) throw Error('denied'); return storage.get(key) ?? null; },
      setItem: (key, value) => { if (blocked) throw Error('denied'); storage.set(key, value); },
    },
  });
  const initial = root.dataset.theme;
  ready = true;
  listeners.DOMContentLoaded();
  return { root, meta, attrs, media, storage, listeners, initial };
}

test('all inline scripts parse and the theme initializes before styles', () => {
  new vm.Script(core, { filename: 'admin-core.js' });
  assert.match(html, /href="\/admin\/assets\/admin\.css"/);
  assert.ok(html.indexOf('admin.css') < html.indexOf('admin-core.js'));
  assert.equal((html.match(/id="theme_toggle"/g) || []).length, 1);
});

test('first visit follows system preference before DOM ready', () => {
  assert.equal(boot().initial, 'light');
  assert.equal(boot({ dark: true }).initial, 'dark');
  assert.equal(boot({ saved: 'invalid', dark: true }).initial, 'dark');
});

test('saved choice overrides system; click persists both modes and accessible names', () => {
  const app = boot({ saved: 'dark' });
  assert.equal(app.root.dataset.theme, 'dark');
  assert.equal(app.attrs['aria-label'], '切换到浅色模式');
  app.listeners.click();
  assert.equal(app.root.dataset.theme, 'light');
  assert.equal(app.storage.get('model-gateway-theme'), 'light');
  assert.equal(app.meta.content, '#f3f6f7');
  assert.equal(app.attrs['aria-label'], '切换到深色模式');
  assert.equal(boot({ saved: app.storage.get('model-gateway-theme'), dark: true }).initial, 'light');
  app.listeners.click();
  assert.equal(app.root.dataset.theme, 'dark');
  assert.equal(app.meta.content, '#0a0d10');
});

test('system changes apply only until a manual choice is made', () => {
  const app = boot();
  app.media.matches = true;
  app.listeners.media();
  assert.equal(app.root.dataset.theme, 'dark');
  app.listeners.click();
  app.listeners.media();
  assert.equal(app.root.dataset.theme, 'light');
});

test('storage denied does not break initialization or switching', () => {
  const app = boot({ blocked: true });
  app.listeners.click();
  assert.equal(app.root.dataset.theme, 'dark');
});

test('cross-tab preferences sync and removal resumes system mode', () => {
  const app = boot({ saved: 'light', dark: true });
  app.listeners.storage({ key: 'unrelated', newValue: 'dark' });
  assert.equal(app.root.dataset.theme, 'light');
  app.listeners.storage({ key: 'model-gateway-theme', newValue: 'dark' });
  assert.equal(app.root.dataset.theme, 'dark');
  app.listeners.storage({ key: 'model-gateway-theme', newValue: null });
  assert.equal(app.root.dataset.theme, 'dark');
  app.media.matches = false;
  app.listeners.media();
  assert.equal(app.root.dataset.theme, 'light');
});
