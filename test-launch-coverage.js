'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLaunchFeed } = require('./lib/model-launches');
const T = Date.parse('2026-09-17T12:00:00Z');
const row = (id, ts = T - 3600000) => ({ id, created: ts / 1000, publish_time: new Date(ts).toISOString().slice(0, 10) });
const names = ['openrouter','zenmux','huggingface','modelscope','nvidia','tokenrouter','orcarouter','sensenova','bailian','zai','bigmodel','google','bai','agnes','dots','siliconflow'];
const providers = names.map(name => ({ name, enabled: true, baseURL: 'https://' + name + '.example/v1', apiKey: 'test' }));

test('all configured providers are covered without unsupported and use independent sources', async () => {
  const calls = [];
  const f = createLaunchFeed({ now: () => T, fetchJSON: async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('wiki.agnes-ai.com')) return require('node:fs').readFileSync(require('node:path').join(__dirname, 'tests', 'fixtures', 'official-pages', url.includes('agnes-30-flash') ? '.tmp-agnes-agnes-30-flash.md' : '.tmp-agnes-agnes-25-pro.md'), 'utf8');
    if (url.includes('docs.z.ai')) return '# Release\n\n<Update label="2026-08-26" description="  GLM-5.3-Flash">\nSee [/guides/vlm/glm-5-3-flash](/guides/vlm/glm-5-3-flash).\n</Update>\n';
    if (url.includes('docs.bigmodel.cn')) return '<Update label="2026-8-19" description="GLM-5.3-Flash 原生多模态模型上线">\n详见 [GLM-5.3-Flash](/glm-5-3-flash)。\n</Update>\n';
    if (url.includes('ai.google.dev')) return '<h2 id="08-26-2026" data-text="August 26, 2026">August 26, 2026</h2> <ul><li>x (<a href="/gemini-api/docs/models/glm-5-3-flash"><code translate="no" dir="ltr">glm-5-3-flash</code></a>)</li></ul>';
    if (url.includes('help.aliyun.com')) return '<table><tr><th>模型类型</th><th>时间</th><th>模型ID</th></tr><tr><td><p>文本生成</p></td><td><p>2026-08-26</p></td><td><p><code>glm-5-3-flash</code></p></td></tr></table>';
    if (url.includes('docs.siliconflow.cn')) return '<article><div class="prose"><div>2026.09.09</div><h3>【接口服务调整】参数调整</h3></div></article>';
    if (url.includes('build.nvidia.com')) return '## Release Date\nBuild.NVIDIA.com - 08/11/2026';
    if (url.includes('docs.b.ai')) return '<h2 id="overview">Overview</h2><p>announced on July 16, 2026. Available through the API as <code>kimi-k3</code></p>';
    if (url.includes('www.tokenrouter.com')) return '<script type="application/ld+json">{"@type":"BlogPosting","datePublished":"2026-08-28T12:00:00Z"}</script><article>TokenRouter is making a self-hosted endpoint for the model available on day 0, with the model identifier z-ai/glm-5.3 .</article>';
    if (url.includes('orcarouter.ai')) return '<article class="blog-article">As of 17 September 2026 the model is <a href="https://www.orcarouter.ai/models/stealth/union-alpha-free">served on OrcaRouter&#x27;s free tier</a></article>';
    return { data: [row('same/model')] };
  } });
  const r = await f.get(providers);
  assert.deepEqual(r.launchProviders.map(p => p.provider), names);
  assert.equal(r.launchProviders.filter(p => p.status === 'ok').length, 16);
  assert.equal(r.newModels.length + r.directoryModels.length, 8);
  for (const name of ['zai', 'bigmodel', 'google', 'bailian', 'siliconflow']) {
    const source = r.launchProviders.find(p => p.provider === name);
    assert.equal(source.status, 'ok');
    assert.equal(source.count, 0);
    assert.equal(source.dateVerified, true);
  }
  assert.equal(calls.length, 20);
  assert.equal(calls.find(c => c.url.includes('zenmux.ai')).opts.headers.Authorization, undefined);
  assert.equal(calls.find(c => c.url.includes('www.tokenrouter.com')).opts.headers.Authorization, undefined);
  await f.get(providers);
  assert.equal(calls.length, 20);
});

test('missing dates and constant placeholders are unknown, never discovery-time releases', async () => {
  const f = createLaunchFeed({ now: () => T, fetchJSON: async () => ({ data: [row('a'), row('b'), { id: 'no/date' }] }) });
  const r = await f.get([providers.find(p => p.name === 'dots')]);
  assert.equal(r.launchProviders[0].status, 'unknown_date');
  assert.equal(r.launchProviders[0].unknownDateCount, 3);
  assert.equal(r.directoryModels.length, 0);
});

test('disabled configured channels remain visible without making requests', async () => {
  let calls = 0;
  const f = createLaunchFeed({ now: () => T, fetchJSON: async () => { calls++; return { data: [] }; } });
  const r = await f.get([{ name: 'stopped', enabled: false, baseURL: 'https://example.com/v1' }]);
  assert.equal(calls, 0);
  assert.equal(r.launchProviders[0].status, 'disabled');
});

test('concurrent requests coalesce per source but not across channels', async () => {
  let calls = 0;
  const f = createLaunchFeed({ now: () => T, fetchJSON: async url => { calls++; await new Promise(r => setTimeout(r, 10)); return { data: [row(url)] }; } });
  const ps = providers.slice(0, 3);
  const [a,b] = await Promise.all([f.get(ps), f.get(ps)]);
  assert.equal(calls, 3);
  assert.deepEqual(a,b);
  assert.equal(new Set([...a.newModels,...a.directoryModels].map(e => e.model)).size, 3);
});

test('stale cache retains last success and retries after 30 seconds, then recovers', async () => {
  let now = T, calls = 0;
  const f = createLaunchFeed({ now: () => now, fetchJSON: async () => { calls++; if(calls === 2) throw Error('HTTP 503'); return { data: [row('new/model')] }; } });
  const ps = [providers[1]];
  await f.get(ps); now += 301000;
  const stale = await f.get(ps);
  assert.equal(stale.launchProviders[0].status, 'stale');
  assert.equal(stale.launchProviders[0].checkedAt, new Date(T).toISOString());
  assert.equal((await f.get(ps)).launchProviders[0].status, 'stale');
  assert.equal(calls, 2);
  now += 31000;
  assert.equal((await f.get(ps)).launchProviders[0].status, 'ok');
  assert.equal(calls, 3);
});

test('changing provider URL or key invalidates its cached result', async () => {
  let calls = 0;
  const f = createLaunchFeed({ now: () => T, fetchJSON: async () => { calls++; return { data: [row('model')] }; } });
  // 使用一个不在内置日期源（FEEDS）中的渠道，验证默认目录解析的缓存按 URL/Key 失效
  const catalogOnly = { name: 'catalog-test', enabled: true, baseURL: 'https://catalog-test.example/v1', apiKey: 'test' };
  const p = { ...catalogOnly };
  await f.get([p]); p.apiKey = 'changed'; await f.get([p]);
  p.baseURL = 'https://new.example/v1'; await f.get([p]);
  assert.equal(calls, 3);
});

test('boundary, future, invalid, and duplicate records handled without cross-channel substitution', async () => {
  const f = createLaunchFeed({ now: () => T, fetchJSON: async () => ({ data: [row('edge', T-7*86400000), row('old',T-7*86400000-1000), row('future',T+1000),row('edge',T-7*86400000),{ id:'bad',created:'2026-09-16' }] }) });
  const catalogOnly = { name: 'catalog-test', enabled: true, baseURL: 'https://catalog-test.example/v1', apiKey: 'test' };
  const r = await f.get([catalogOnly]);
  assert.deepEqual(r.directoryModels.map(m => m.model), ['edge']);
  assert.equal(r.launchProviders[0].unknownDateCount, 2);
});
