'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createLaunchFeed } = require('./lib/model-launches');
const { AGNES_PAGES, parseAgnesDoc } = require('./lib/supplier-release-dates');
const T = Date.parse('2026-09-17T12:00:00Z');
const bodies = AGNES_PAGES.map(p => fs.readFileSync(path.join(__dirname, 'tests', 'fixtures', 'official-pages', p.kind === 'accessed' ? '.tmp-agnes-agnes-30-flash.md' : '.tmp-agnes-agnes-25-pro.md'), 'utf8'));
test('Agnes accepts specified September 11 date but never later benchmark updates', () => {
  assert.equal(parseAgnesDoc(AGNES_PAGES[0], bodies[0]), Date.UTC(2026, 8, 11));
  assert.equal(parseAgnesDoc(AGNES_PAGES[0], bodies[0].replace('September 11, 2026', 'September 17, 2026')), null);
  assert.equal(parseAgnesDoc(AGNES_PAGES[0], bodies[0].replaceAll('`agnes-3.0-flash`', '`other`')), null);
  assert.equal(parseAgnesDoc(AGNES_PAGES[1], bodies[1]), Date.UTC(2026, 7, 1));
});
test('Agnes shows only Flash in seven days, with public source and explicit exception note', async () => {
  const f = createLaunchFeed({ now: () => T, fetchJSON: async (url, opts) => {
    assert.deepEqual(opts, { headers: {}, raw: true });
    return bodies[AGNES_PAGES.findIndex(p => p.url === url)];
  } });
  const r = await f.get([{ name: 'agnes', apiKey: 'never-send' }]);
  assert.equal(r.newModels.length, 1);
  assert.equal(r.newModels[0].model, 'agnes-3.0-flash');
  assert.equal(r.newModels[0].launchedAt, '2026-09-11T00:00:00.000Z');
  assert.equal(r.newModels[0].sourceURL, AGNES_PAGES[0].url);
  assert.match(r.launchProviders[0].coverageNote, /用户指定/);
  assert.equal(r.launchProviders[0].total, 2);
});
