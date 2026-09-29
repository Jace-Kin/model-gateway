'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fetchBaiDates, extractOverviewFirstParagraph, parseReleaseDate, extractModelLinks, BAI_SEED_URL } = require('./lib/bai-launch-dates');
const { createLaunchFeed } = require('./lib/model-launches');
const T = Date.parse('2026-09-17T12:00:00Z');
const pages = Object.fromEntries(['kimi-k3', 'gemini-3-8-flash', 'glm-5-3-flash'].map(slug => ['https://docs.b.ai/llmservice/models/' + slug, fs.readFileSync(path.join(__dirname, 'tests', 'fixtures', 'official-pages', '.tmp-bai-' + slug + '.html'), 'utf8')]));
const provider = { name: 'bai', models: ['kimi-k3','gemini-3.8-flash','glm-5.3-flash'].map(id => ({ id })) };
function getter() {
  return async (url, opts) => { assert.deepEqual(opts, { headers: {}, raw: true }); assert.ok(pages[url], url); return pages[url]; };
}
test('real Overview dates parse including Z.AI while promotions and invalid dates do not', () => {
  assert.deepEqual(Object.values(pages).map(p => parseReleaseDate(extractOverviewFirstParagraph(p))), ['2026-07-16','2026-09-02','2026-08-26']);
  assert.equal(parseReleaseDate('The offer begins on September 12, 2026'), null);
  assert.equal(parseReleaseDate('announced on February 30, 2026'), null);
  assert.equal(extractOverviewFirstParagraph('<p>announced on July 1, 2026</p>'), null);
});
test('discovery normalizes same-host links and rejects foreign hosts', () => {
  const urls = extractModelLinks(pages[BAI_SEED_URL]);
  assert.ok(urls.includes(BAI_SEED_URL));
  assert.ok(urls.includes('https://docs.b.ai/llmservice/models/glm-5-3-flash'));
  assert.deepEqual(extractModelLinks('<a href="https://evil.example/llmservice/models/x">x</a>'), []);
});
test('three official details map exact configured IDs without credentials', async () => {
  const r = await fetchBaiDates(getter(), T, provider);
  assert.equal(r.total, 3); assert.equal(r.entries.length, 3); assert.equal(r.partial, false);
  const glm = r.entries.find(e => e.model === 'glm-5.3-flash');
  assert.equal(glm.ts, Date.parse('2026-08-26T00:00:00Z'));
  assert.equal(glm.sourceURL, 'https://docs.b.ai/llmservice/models/glm-5-3-flash');
});
test('ambiguous normalized identity does not invent an API ID', async () => {
  const r = await fetchBaiDates(getter(), T, { models: [...provider.models, { id: 'glm-5-3-flash' }] });
  assert.equal(r.entries.length, 2);
  assert.ok(r.notes.some(n => n.status === 'ambiguous_identity'));
});
test('individual failure is partial and preserves other dates; seed failure rejects', async () => {
  const good = getter();
  const r = await fetchBaiDates(async (url, opts) => { if (url.includes('gemini-3-8')) throw Error('HTTP 503'); return good(url, opts); }, T, provider);
  assert.equal(r.partial, true); assert.equal(r.entries.length, 2); assert.equal(r.unknownDateCount, 0);
  assert.equal(r.notes.filter(n => n.status === 'error').length, 1);
  await assert.rejects(fetchBaiDates(async () => { throw Error('HTTP 503'); }, T, provider), /HTTP 503/);
});
test('future dates are excluded without being fetch failures', async () => {
  const r = await fetchBaiDates(getter(), Date.parse('2026-07-01'), provider);
  assert.equal(r.entries.length, 0); assert.equal(r.partial, false); assert.equal(r.unknownDateCount, 3);
});
test('feed caches full history, preserves failed-page history and isolates provider ID changes', async () => {
  let now = T, fail = false, calls = 0;
  const good = getter();
  const f = createLaunchFeed({ now: () => now, fetchJSON: async (url, opts) => { calls++; if (fail && url.includes('gemini-3-8')) throw Error('HTTP 503'); return good(url, opts); } });
  const a = await f.get([provider], { days: 36500 });
  assert.equal(a.newModels.length, 3); assert.equal(calls, 3);
  await f.get([provider]); assert.equal(calls, 3);
  now += 301000; fail = true;
  const stale = await f.get([provider], { days: 36500 });
  assert.equal(stale.launchProviders[0].status, 'stale'); assert.equal(stale.newModels.length, 3);
  assert.match(stale.launchProviders[0].coverageNote, /1页失败/);
  fail = false;
  const changed = await f.get([{ name: 'bai', models: [{ id: 'kimi-k3' }] }], { days: 36500 });
  assert.equal(changed.newModels.length, 1);
});
