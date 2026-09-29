'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseNvidiaRelease, NVIDIA_PAGES } = require('./lib/supplier-release-dates');
const { createLaunchFeed, FEEDS } = require('./lib/model-launches');
const T = Date.parse('2026-09-17T12:00:00Z');
const card = '## Release Date\\nHugging Face - 09/12/2026\\nBuild.NVIDIA.com - 09/15/2026\\n';
const bai = date => `<h2 id="overview">Overview</h2><p>Kimi K3 announced on ${date}. Available through the API as <code>kimi-k3</code></p>`;
const token = date => `<script type="application/ld+json">{"@type":"BreadcrumbList","datePublished":"2026-09-17"}</script><script type="application/ld+json">{"@type":"BlogPosting","datePublished":"${date}","dateModified":"2026-09-17T12:00:00Z"}</script><article>TokenRouter is making a self-hosted endpoint for the model available on day 0, with the model identifier z-ai/glm-5.3 .</article>`;
test('NVIDIA prefers hosted platform date and supports release table', () => {
  assert.equal(parseNvidiaRelease(card), Date.parse('2026-09-15T00:00:00Z'));
  assert.equal(parseNvidiaRelease('**Model Release Date:** September 25, 2024'), Date.parse('2024-09-25T00:00:00Z'));
  assert.equal(parseNvidiaRelease('| **Release Date** | August 11, 2026 |'), Date.parse('2026-08-11T00:00:00Z'));
  assert.equal(parseNvidiaRelease('updated: 2026-09-17\n## Model Dates\nSeptember 2026'), null);
  assert.equal(parseNvidiaRelease('## Release Date\nBuild.NVIDIA.com - 02/30/2026'), null);
});
test('NVIDIA public requests preserve per-model URLs, coalesce, and retain stale data', async () => {
  let now = T, fail = false, calls = 0;
  const feed = createLaunchFeed({ now: () => now, fetchJSON: async (url, opts) => {
    calls++; assert.deepEqual(opts, { headers: {}, raw: true });
    if (fail && url === NVIDIA_PAGES[0].url) throw Error('HTTP 503');
    return card;
  } });
  const ps = [{ name: 'nvidia', apiKey: 'must-not-send' }];
  const [r] = await Promise.all([feed.get(ps), feed.get(ps)]);
  assert.equal(calls, 4); assert.equal(r.newModels.length, 4);
  for (const page of NVIDIA_PAGES) assert.equal(r.newModels.find(m => m.model === page.model).sourceURL, page.url);
  now += 301000; fail = true;
  const stale = await feed.get(ps);
  assert.equal(stale.launchProviders[0].status, 'stale');
  assert.equal(stale.launchProviders[0].checkedAt, new Date(T).toISOString());
  assert.deepEqual([...stale.newModels].sort((a, b) => a.model.localeCompare(b.model)), [...r.newModels].sort((a, b) => a.model.localeCompare(b.model)));
});
test('NVIDIA first failure is error, not successful empty coverage', async () => {
  const r = await createLaunchFeed({ fetchJSON: async () => 'no release field' }).get([{ name: 'nvidia' }]);
  assert.equal(r.launchProviders[0].status, 'error');
  assert.deepEqual(r.newModels, []);
});
test('B.AI requires explicit API identity and rejects promotions or invalid dates', () => {
  assert.equal(FEEDS.bai.parseText(bai('July 16, 2026'), T)[0].model, 'kimi-k3');
  assert.throws(() => FEEDS.bai.parseText(bai('February 30, 2026'), T), /公告结构/);
  assert.throws(() => FEEDS.bai.parseText(bai('July 16, 2026').replace('Available through the API as', 'Named'), T), /公告结构/);
  assert.throws(() => FEEDS.bai.parseText('<h2 id="overview">Overview</h2><p>No date</p><section>announced on September 12, 2026</section>', T), /公告结构/);
});
test('TokenRouter requires availability statement and BlogPosting publication date', () => {
  assert.equal(FEEDS.tokenrouter.parseText(token('2026-08-28T12:00:00Z'), T)[0].ts, Date.parse('2026-08-28T00:00:00Z'));
  assert.throws(() => FEEDS.tokenrouter.parseText(token('2026-02-30T12:00:00Z'), T), /公告结构/);
  assert.throws(() => FEEDS.tokenrouter.parseText(token('2026-08-28T12:00:00Z').replace('available on day 0', 'discounted'), T), /公告结构/);
  assert.deepEqual(FEEDS.tokenrouter.parseText(token('2026-09-18T12:00:00Z'), T), []);
});
test('B.AI and TokenRouter history stays outside NEW and uses public sources', async () => {
  const r = await createLaunchFeed({ now: () => T, fetchJSON: async (url, opts) => {
    assert.deepEqual(opts.headers, {}); assert.equal(opts.raw, true);
    return url.includes('docs.b.ai') ? bai('July 16, 2026') : token('2026-08-28T12:00:00Z');
  } }).get([{ name: 'bai', apiKey: 'secret' }, { name: 'tokenrouter', apiKey: 'secret' }]);
  assert.deepEqual(r.newModels, []);
  for (const p of r.launchProviders) { assert.equal(p.status, 'ok'); assert.match(p.coverageNote, /仅覆盖/); }
});
test('captured supplier pages reproduce confirmed IDs and dates', () => {
  for (const [name, file, id, day] of [
    ['bai', '.tmp-bai-kimi-k3.html', 'kimi-k3', '2026-07-16'],
    ['tokenrouter', '.tmp-tr-glm53-blog.html', 'z-ai/glm-5.3', '2026-08-28']
  ]) {
    const entries = FEEDS[name].parseText(fs.readFileSync(path.join(__dirname, 'tests', 'fixtures', 'official-pages', file), 'utf8'), T);
    assert.equal(entries[0].model, id);
    assert.equal(new Date(entries[0].ts).toISOString().slice(0, 10), day);
  }
});
