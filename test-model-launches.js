'use strict';
// model-launches 单测：窗口边界 / 无效日期 / 失败 stale / 缓存 / unsupported
const { test } = require('node:test');
const assert = require('node:assert');
const { createLaunchFeed, FEEDS } = require('./lib/model-launches');

const DAY = 86400000;

function mockFetch(responses) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const r = responses[calls.length - 1] ?? responses[responses.length - 1];
    if (r instanceof Error) throw r;
    return r;
  };
  fn.calls = calls;
  return fn;
}

function feedBody(entries) {
  return { data: entries.map(([id, created, mods]) => ({ id, created, architecture: mods ? { output_modalities: mods } : undefined })) };
}

test('精确7天边界内、超期1ms剔除、未来时间剔除', async () => {
  const nowTs = 1_800_000_000_000;
  const body = feedBody([
    ['a/exact', (nowTs - 7 * DAY) / 1000],
    ['b/expired', (nowTs - 7 * DAY - 1) / 1000],
    ['c/future', (nowTs + DAY) / 1000],
    ['d/fresh', (nowTs - DAY) / 1000],
  ]);
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: mockFetch([body]) });
  const r = await feed.get([{ name: 'openrouter', displayName: 'OpenRouter', enabled: true }]);
  assert.deepEqual(r.newModels.map((e) => e.model), ['d/fresh', 'a/exact']); // ts 降序
  assert.equal(r.newModels[0].launchedAt, new Date(nowTs - DAY).toISOString());
});

test('非整数/负数/字符串 created、缺 id 均忽略', async () => {
  const nowTs = 1_800_000_000_000;
  const body = { data: [
    { id: 'x/str', created: String(Math.floor(nowTs / 1000)) },
    { id: 'x/float', created: nowTs / 1000 + 0.5 },
    { id: 'x/neg', created: -5 },
    { created: Math.floor(nowTs / 1000) },
    { id: 'x/ok', created: Math.floor((nowTs - 3600 * 1000) / 1000) },
  ] };
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: mockFetch([body]) });
  const r = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.deepEqual(r.newModels.map((e) => e.model), ['x/ok']);
});

test('非文本模态(图像)模型剔除，无模态字段保留', async () => {
  const nowTs = 1_800_000_000_000;
  const body = feedBody([
    ['img/only', nowTs / 1000, ['image']],
    ['multi/ok', nowTs / 1000, ['text', 'image']],
    ['plain/ok', nowTs / 1000],
  ]);
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: mockFetch([body]) });
  const r = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.deepEqual(r.newModels.map((e) => e.model), ['multi/ok', 'plain/ok']);
});

test('新目录模型不在本地配置也可见（feed 独立于 cfg.models）', async () => {
  const nowTs = 1_800_000_000_000;
  const body = feedBody([['brand/new-model', (nowTs - 3600 * 1000) / 1000]]);
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: mockFetch([body]) });
  const r = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(r.newModels[0].model, 'brand/new-model');
  assert.equal(r.newModels[0].provider, 'openrouter');
});

test('缺少渠道地址明确报错，不迁移别家来源', async () => {
  const nowTs = 1_800_000_000_000;
  const body = feedBody([['a/new', (nowTs - 3600 * 1000) / 1000]]);
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: mockFetch([body]) });
  const r = await feed.get([
    { name: 'openrouter', enabled: true },
    { name: 'unconfigured', enabled: true },
  ]);
  const tr = r.launchProviders.find((x) => x.provider === 'unconfigured');
  assert.equal(tr.status, 'error');
  assert.equal(tr.error, '缺少供应商 API 地址');
  assert.ok(!r.newModels.some((e) => e.provider === 'unconfigured'));
});

test('禁用供应商仍显示状态且不拉取', async () => {
  const feed = createLaunchFeed({ now: () => 1_800_000_000_000, fetchJSON: mockFetch([feedBody([])]) });
  const r = await feed.get([{ name: 'openrouter', enabled: false }]);
  assert.equal(r.newModels.length, 0);
  assert.equal(r.launchProviders.length, 1);
  assert.equal(r.launchProviders[0].status, 'disabled');
});

test('上游失败：保留旧数据标 stale，不虚报无新增', async () => {
  const nowTs = 1_800_000_000_000;
  const okBody = feedBody([['a/new', (nowTs - 3600 * 1000) / 1000]]);
  const clock = { t: nowTs };
  const fetcher = mockFetch([okBody, new Error('HTTP 503'), new Error('HTTP 503')]);
  const feed = createLaunchFeed({ now: () => clock.t, fetchJSON: fetcher });
  const r1 = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(r1.launchProviders[0].status, 'ok');
  assert.equal(r1.launchProviders[0].checkedAt, new Date(nowTs).toISOString());
  clock.t += 6 * 60000; // 缓存过期后失败
  const r2 = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(r2.launchProviders[0].status, 'stale');
  assert.equal(r2.newModels.length, 1); // 旧数据仍在，不算「无新增」
  assert.equal(r2.launchProviders[0].checkedAt, new Date(nowTs).toISOString()); // 最后成功时间保留
  assert.ok(r2.launchProviders[0].error.includes('503'));
});

test('失败短缓存 30s 内不重复请求', async () => {
  const nowTs = 1_800_000_000_000;
  const clock = { t: nowTs };
  const fetcher = mockFetch([new Error('boom')]);
  const feed = createLaunchFeed({ now: () => clock.t, fetchJSON: fetcher });
  await feed.get([{ name: 'openrouter', enabled: true }]);
  await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(fetcher.calls.length, 1);
  clock.t += 31000;
  await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(fetcher.calls.length, 2);
});

test('5 分钟缓存内复用，跨过缓存期滚动窗口生效', async () => {
  const nowTs = 1_800_000_000_000;
  const clock = { t: nowTs };
  const body = feedBody([
    ['a/in-window', (nowTs - 7 * DAY + 60000) / 1000],
    ['b/borderline', (nowTs - 7 * DAY - 60000) / 1000],
  ]);
  const fetcher = mockFetch([body]);
  const feed = createLaunchFeed({ now: () => clock.t, fetchJSON: fetcher });
  const r1 = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(r1.newModels.length, 1);
  clock.t += 6 * 60000; // 缓存过期，重新拉取
  const r2 = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(fetcher.calls.length, 2);
  assert.equal(r2.newModels.length, 0); // a 也滚出窗口
});

test('并发 get 合并为一次请求', async () => {
  const nowTs = 1_800_000_000_000;
  let resolveFetch;
  const fetcher = async () => new Promise((r) => { resolveFetch = r; setTimeout(() => r(feedBody([['a/new', nowTs / 1000]])), 10); });
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: fetcher });
  const [r1, r2] = await Promise.all([feed.get([{ name: 'openrouter', enabled: true }]), feed.get([{ name: 'openrouter', enabled: true }])]);
  assert.equal(r1.newModels.length, 1);
  assert.equal(r2.newModels.length, 1);
});

test('响应非 JSON / 非 200 报可读错误', async () => {
  const feed = createLaunchFeed({ now: () => 1_800_000_000_000, fetchJSON: async () => { throw new Error('HTTP 500'); } });
  const r = await feed.get([{ name: 'openrouter', enabled: true }]);
  assert.equal(r.launchProviders[0].status, 'error');
  assert.equal(r.launchProviders[0].checkedAt, null);
  assert.equal(r.launchProviders[0].error, 'HTTP 500');
  assert.equal(r.newModels.length, 0);
});

test('parseEntries 独立导出可用', () => {
  const entries = FEEDS.openrouter.parse(feedBody([['a/b', 1700000000]]));
  assert.deepEqual(entries, [{ model: 'a/b', ts: 1700000000000 }]);
});

// ---- Zenmux feed ----

function zmBody(entries) {
  return { data: entries.map(([id, publish, created, mods]) => ({
    id, publish_time: publish, created, output_modalities: mods,
  })) };
}

test('zenmux: 按 publish_time 纳入最近上架；无效/图像剔除', async () => {
  const nowTs = Date.parse('2026-09-17T12:00:00Z');
  const body = zmBody([
    ['a/recent', '2026-09-16', Math.floor((nowTs - DAY) / 1000)],
    ['b/no-date', null, null],
    ['c/bad-created', null, -5],
    ['img/only', '2026-09-16', Math.floor((nowTs - DAY) / 1000), ['image']],
    ['multi/ok', '2026-09-16', Math.floor((nowTs - DAY) / 1000), ['text', 'image']],
  ]);
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: mockFetch([body]) });
  const r = await feed.get([{ name: 'zenmux', displayName: 'Zenmux', enabled: true }]);
  assert.deepEqual(r.directoryModels, []);
  assert.deepEqual(r.newModels.map((e) => e.model), ['a/recent', 'multi/ok']);
  assert.equal(r.newModels[0].publishTime, '2026-09-16');
  assert.equal(r.newModels[0].launchedAt, '2026-09-16T00:00:00.000Z');
  assert.equal(r.newModels[0].dateBasis, 'supplier_publish_time');
  const z = r.launchProviders.find((x) => x.provider === 'zenmux');
  assert.equal(z.status, 'ok');
  assert.equal(z.dateVerified, true);
  assert.equal(z.count, 2);
});

test('zenmux: publish_time controls window; missing or invalid values never fall back to created', async () => {
  const nowTs = Date.parse('2026-09-17T12:00:00Z');
  const recent = nowTs / 1000;
  const body = zmBody([
    ['valid/no-created', '2026-09-16', null],
    ['valid/old-created', '2026-09-15', 1],
    ['missing/date', null, recent],
    ['invalid/date', '2026-02-30', recent],
    ['old/published', '2026-08-01', recent],
    ['future/published', '2026-09-18', 1],
    ['boundary/day', '2026-09-10', recent],
  ]);
  const r = await createLaunchFeed({ now: () => nowTs, fetchJSON: async () => body }).get([{ name: 'zenmux' }]);
  assert.deepEqual(r.newModels.map(e => e.model), ['valid/no-created', 'valid/old-created']);
  assert.equal(r.launchProviders[0].unknownDateCount, 3);
  assert.deepEqual(r.directoryModels, []);
});

test('zenmux: 窗口外条目剔除', async () => {
  const nowTs = Date.parse('2026-09-17T12:00:00Z');
  const body = zmBody([
    ['old/model', '2026-08-01', Date.parse('2026-08-01T00:00:00Z') / 1000],
    ['future/model', '9999-12-31', 4000000000],
    ['ok/model', '2026-09-12', Date.parse('2026-09-12T00:00:00Z') / 1000],
  ]);
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: mockFetch([body]) });
  const r = await feed.get([{ name: 'zenmux', enabled: true }]);
  assert.deepEqual(r.newModels.map((e) => e.model), ['ok/model']);
});

test('zenmux 与 openrouter 缓存互相隔离（同 feed 并发查询不串渠道）', async () => {
  const nowTs = 1_800_000_000_000;
  const orBody = feedBody([['or/new', (nowTs - 3600 * 1000) / 1000]]);
  const zmBodyObj = zmBody([['zm/new', new Date(nowTs).toISOString().slice(0, 10), nowTs / 1000]]);
  const fetcher = mockFetch([orBody, zmBodyObj]);
  const feed = createLaunchFeed({ now: () => nowTs, fetchJSON: fetcher });
  const r = await feed.get([
    { name: 'openrouter', enabled: true },
    { name: 'zenmux', displayName: 'Zenmux', enabled: true },
  ]);
  const orModels = r.newModels.filter((e) => e.provider === 'openrouter').map((e) => e.model);
  const zmDir = r.newModels.filter((e) => e.provider === 'zenmux').map((e) => e.model);
  assert.deepEqual(orModels, ['or/new']);
  assert.deepEqual(zmDir, ['zm/new']);
  assert.equal(fetcher.calls.length, 2);
});

test('zenmux 解析真实响应结构（公开接口实测样例）', () => {
  const sample = { data: [{ id: 'inclusionai/ling-3.0-flash-vl', object: 'model', display_name: 'inclusionAI: Ling-3.0-flash-VL', created: 1789455910, owned_by: 'inclusionai', output_modalities: ['text'], publish_time: '2026-09-15' }] };
  const entries = FEEDS.zenmux.parse(sample);
  assert.deepEqual(entries, [{ model: 'inclusionai/ling-3.0-flash-vl', ts: Date.parse('2026-09-15T00:00:00Z'), publishTime: '2026-09-15', datePrecision: 'day' }]);
});

// ---- 官方公告解析器（zai/bigmodel Mintlify、google changelog、bailian 上架表） ----
const { createLaunchFeed: clf } = require('./lib/model-launches');

test('公告解析：Mintlify 日期（含非零填充）+ 链接 slug 提取 + 首次上线优先 + 窗口过滤', async () => {
  const nowTs = Date.parse('2026-09-17T12:00:00Z');
  const text = [
    '<Update label="2026-09-16" description="  GLM-5.9">',
    '参见 [/guides/lm/glm-5-9](/guides/lm/glm-5-9)。</Update>',
    '<Update label="2026-09-10" description="GLM-5.9 预览版上线">', // 同模型更早公告 → 取这次
    '模型 [GLM-5.9](/glm-5-9) 上线。</Update>',
    '<Update label="2026-8-19" description="GLM-5.3-Flash 原生多模态模型上线">',
    '详见 [GLM-5.3-Flash](/glm-5-3-flash)。</Update>',
    '<Update label="2026-09-12" description="GLM Coding Plan 团队版上线">',
    '套餐见 [pricing](/pricing)。</Update>',
    '<Update label="2026-09-20" description="未来条目"><a href="/x/glm-99">glm-99</a></Update>',
  ].join('\n');
  const feed = clf({ now: () => nowTs, fetchJSON: async () => text });
  const r = await feed.get([{ name: 'zai' }]);
  const entries = FEEDS.zai.parseText(text, nowTs);
  assert.deepEqual(entries.map(e => [e.model, new Date(e.ts).toISOString().slice(0, 10)]), [
    ['glm-5.9', '2026-09-10'], ['glm-5.3-flash', '2026-08-19'],
  ]);
  assert.ok(entries.every(e => e.datePrecision === 'day'));
  assert.equal(r.launchProviders[0].status, 'ok');
  assert.deepEqual(r.newModels, []);
});

test('公告解析：非模型公告（套餐/活动）整块跳过；非 Markdown 报可读错误', async () => {
  const nowTs = Date.parse('2026-09-17T12:00:00Z');
  const plan = '<Update label="2026-09-14" description="限时活动：免费额度翻倍">见 [/pricing](/pricing)。</Update>';
  const f1 = clf({ now: () => nowTs, fetchJSON: async () => plan });
  assert.deepEqual((await f1.get([{ name: 'bigmodel' }])).newModels, []);
  const f2 = clf({ now: () => nowTs, fetchJSON: async () => ({ data: [] }) });
  const r2 = await f2.get([{ name: 'bigmodel' }]);
  assert.equal(r2.launchProviders[0].status, 'error');
  assert.equal(r2.launchProviders[0].error, '响应不是 Markdown');
});

test('google changelog 解析真实结构（h2 日期段 + code 模型 id，首次 GA 优先）', async () => {
  const nowTs = Date.parse('2026-09-17T12:00:00Z');
  const html = '<h2 id="09-15-2026" data-text="September 15, 2026">September 15, 2026</h2>' +
    '<ul><li><p><strong>Gemini 3.8 Live generally available (GA)</strong>: Released</p><ul>' +
    ' (<a href="/gemini-api/docs/models/gemini-3.8-live"><code translate="no" dir="ltr">gemini-3.8-live</code></a>)' +
    ' (<a href="/gemini-api/docs/models/gemini-3.8-live-extended-thinking"><code translate="no" dir="ltr">gemini-3.8-live-extended-thinking</code></a>)' +
    '</ul><p>see <a href="/gemini-api/docs/live-api">Live API guide</a></p></li></ul>' +
    '<h2 id="09-03-2026" data-text="September 3, 2026">September 3, 2026</h2>' +
    '<ul><li><a href="/gemini-api/docs/models/lyria-3.5"><code translate="no" dir="ltr">lyria-3.5</code></a> GA</li></ul>';
  const feed = clf({ now: () => nowTs, fetchJSON: async () => html });
  const r = await feed.get([{ name: 'google' }]);
  assert.deepEqual(r.newModels.map(e => e.model).sort(), ['gemini-3.8-live', 'gemini-3.8-live-extended-thinking']);
  assert.ok(r.newModels.every(e => e.launchedAt.slice(0, 10) === '2026-09-15' && e.datePrecision === 'day'));
});

test('bailian 上架表解析真实结构（td 行：类型/日期/模型ID，快照别名不误报）', async () => {
  const nowTs = Date.parse('2026-09-17T12:00:00Z');
  const html = '<table><thead><tr><th>模型类型</th><th>时间</th><th>模型ID</th></tr></thead><tbody>' +
    '<tr><td><p>文本生成</p></td><td><p>2026-09-13</p></td><td><p><code>deepseek-v4.1-flash</code></p></td><td><p>轻量旗舰</p></td></tr>' +
    '<tr><td><p>文本生成</p></td><td><p>2026-09-02</p></td><td><p><code>qwen3.8-max-0902</code></p></td><td><p>快照版本</p></td></tr>' +
    '<tr><td><p>说明</p></td><td><p>无日期行</p></td></tr>' +
    '</tbody></table>';
  const feed = clf({ now: () => nowTs, fetchJSON: async () => html });
  const r = await feed.get([{ name: 'bailian' }]);
  assert.deepEqual(r.newModels.map(e => e.model), ['deepseek-v4.1-flash']);
  assert.equal(r.newModels[0].datePrecision, 'day');
});

test('bailian 上架表解析所有类型并保留模型 ID 大小写', () => {
  const nowTs = Date.parse('2026-09-17T12:00:00Z');
  const html = '<table><thead><tr><th>模型类型</th><th>时间</th><th>模型ID</th></tr></thead><tbody>' +
    '<tr><td><p>世界模型</p></td><td><p>2026-09-17</p></td><td><p><code>happyoyster-1.0-adventure</code></p></td><td><p>描述</p></td></tr>' +
    '<tr><td><p>文本向量</p></td><td><p>2026-09-01</p></td><td><p><code>qwen3.7-text-embedding-flash</code></p></td><td><p>描述</p></td></tr>' +
    '<tr><td><p>文本生成、深度思考、视觉理解</p></td><td><p>2026-08-31</p></td><td><p><code>ZHIPU/GLM-5.3-Flash</code></p></td><td><p>描述</p></td></tr>' +
    '</tbody></table>';
  const entries = FEEDS.bailian.parseText(html, nowTs);
  assert.deepEqual(entries.map(e => e.model), ['happyoyster-1.0-adventure', 'qwen3.7-text-embedding-flash', 'ZHIPU/GLM-5.3-Flash']);
});
