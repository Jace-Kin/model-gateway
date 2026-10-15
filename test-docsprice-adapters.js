'use strict';
// docsprice 网络适配器测试：通过注入 fetchDoc 模拟各供应商官方源，验证价格/免费状态写入。
// 覆盖 modelsapi / markdown / htmltable / oneapi / tokenrouter / hf-router。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { syncProviderDocs } = require('./lib/docsprice');

function providerWith(models, docs) {
  return { name: 'fixture', displayName: 'Fixture', baseURL: 'https://api.example.test/v1', docs, models };
}

function run(docs, html, models = [{ id: 'fixture/model' }], extra = {}) {
  const provider = { name: 'fixture', displayName: 'Fixture', baseURL: 'https://api.example.test/v1', docs, models };
  return syncProviderDocs(provider, () => {}, { fetchDoc: async () => html, ...extra });
}

test('modelsapi writes numeric prices and upstream source', async () => {
  const provider = providerWith([{ id: 'fixture/model' }], { type: 'modelsapi', url: 'https://api.example.test/v1', from: 'self' });
  const r = await syncProviderDocs(provider, () => {}, {
    fetchDoc: async () => JSON.stringify({
      data: [{ id: 'fixture/model', pricing: { prompt: 0.5, completion: 1.5 }, publish_time: '2026-09-10T00:00:00Z' }],
    }),
  });
  assert.equal(r.ok, true);
  const m = provider.models[0];
  assert.equal(m.priceIn, 0.5);
  assert.equal(m.priceOut, 1.5);
  assert.equal(m.priceSource, 'upstream');
});

test('modelsapi treats all-zero price as free', async () => {
  const provider = providerWith([{ id: 'fixture/model' }], { type: 'modelsapi', url: 'https://api.example.test/v1' });
  await syncProviderDocs(provider, () => {}, {
    fetchDoc: async () => JSON.stringify({ data: [{ id: 'fixture/model', pricing: { prompt: 0, completion: 0 } }] }),
  });
  const m = provider.models[0];
  assert.equal(m.promoFree, true);
  assert.equal(m.priceIn, 0);
  assert.equal(m.priceSource, 'promo');
});

test('modelsapi ignores malformed payload and sets error without throwing', async () => {
  const provider = providerWith([{ id: 'fixture/model' }], { type: 'modelsapi', url: 'https://api.example.test/v1' });
  const r = await syncProviderDocs(provider, () => {}, { fetchDoc: async () => 'not json' });
  assert.equal(r.ok, false);
  assert.match(r.err, /解析失败/);
});

test('markdown table writes standard prices and supports free cells', async () => {
  const md = '| Model | Input | Output |\n|---|---|---|\n| fixture/model | $0.5 | $1.5 |\n| fixture/free | Free | Free |\n';
  const provider = providerWith([
    { id: 'fixture/model' },
    { id: 'fixture/free' },
  ], { type: 'markdown', url: 'https://docs.example.test/pricing.md' });
  await syncProviderDocs(provider, () => {}, { fetchDoc: async () => md });
  const [paid, free] = provider.models;
  assert.equal(paid.priceIn, 0.5);
  assert.equal(paid.priceOut, 1.5);
  assert.equal(paid.priceSource, 'doc');
  assert.equal(free.promoFree, true);
  assert.equal(free.priceIn, 0);
});

test('htmltable parses Google-style Standard tier prices', async () => {
  const html = '<h2>Gemini 2.5 Pro</h2><h3>Standard</h3><tr><td>Input price</td><td>$1.25</td></tr><tr><td>Output price</td><td>$10.00</td></tr>';
  const provider = providerWith([{ id: 'google/gemini-2.5-pro' }], { type: 'htmltable', url: 'https://ai.google.dev/gemini-api/docs/pricing' });
  await syncProviderDocs(provider, () => {}, { fetchDoc: async () => html });
  const m = provider.models[0];
  assert.equal(m.priceIn, 1.25);
  assert.equal(m.priceOut, 10);
  assert.equal(m.priceSource, 'doc');
});

test('oneapi parses ratio-based pricing into USD per MTok', async () => {
  const json = JSON.stringify({ data: [{ model_name: 'fixture/model', model_ratio: 1.5, completion_ratio: 2 }] });
  const provider = providerWith([{ id: 'fixture/model' }], { type: 'oneapi', url: 'https://api.orcarouter.test' });
  await syncProviderDocs(provider, () => {}, { fetchDoc: async () => json });
  const m = provider.models[0];
  assert.equal(m.priceIn, 3); // ratio*2
  assert.equal(m.priceOut, 6); // 3*2
});

test('tokenrouter parses ratio pricing with free tier', async () => {
  const json = JSON.stringify({ data: [{ model_name: 'fixture/model', model_ratio: 0.5, completion_ratio: 2 }, { model_name: 'fixture/free', model_ratio: 0 }] });
  const provider = providerWith([{ id: 'fixture/model' }, { id: 'fixture/free' }], { type: 'tokenrouter-pricing' });
  await syncProviderDocs(provider, () => {}, { fetchDoc: async () => json });
  const [paid, free] = provider.models;
  assert.equal(paid.priceIn, 1); // 0.5*2
  assert.equal(paid.priceOut, 2); // 1*2
  assert.equal(free.promoFree, true);
});

test('hf-router picks the cheapest live provider price', async () => {
  const json = JSON.stringify({
    data: [{
      id: 'fixture/model',
      providers: [
        { status: 'live', provider: 'p1', pricing: { input: 2, output: 3 } },
        { status: 'live', provider: 'p2', pricing: { input: 1, output: 1.5 } },
        { status: 'dead', provider: 'p3', pricing: { input: 0.1, output: 0.2 } },
      ],
    }],
  });
  const provider = providerWith([{ id: 'fixture/model' }], { type: 'hf-router' });
  await syncProviderDocs(provider, () => {}, { fetchDoc: async () => json });
  const m = provider.models[0];
  assert.equal(m.priceIn, 1);
  assert.equal(m.priceOut, 1.5);
  assert.equal(m.priceSource, 'upstream');
});

test('baidocs parses standard pricing table and promo free', async () => {
  // baidocs 标准价格表至少 5 列：第 1 列模型名、第 2 列输入、第 5 列输出
  const priceHtml = '<tr><td>Model</td><td>Input</td><td>C</td><td>D</td><td>Output</td></tr><tr><td>glm-5.2</td><td>0.84</td><td>-</td><td>-</td><td>2.64</td></tr>';
  const promoHtml = '<section class="card_free_xxx"><h3>qwen3.8-flash</h3><div class="detail_xxx">限时免费</div></section>';
  // relChecked=true 让适配器跳过详情页发布日期抓取（fetchDocStatus 未注入，避免真实网络）
  const provider = providerWith([{ id: 'glm-5.2', relChecked: true }, { id: 'qwen3.8-flash', relChecked: true }], { type: 'baidocs', url: 'https://docs.b.test' });
  await syncProviderDocs(provider, () => {}, {
    fetchDoc: async (host, path) => (path.includes('promotions') ? promoHtml : path.includes('pricing') ? priceHtml : null),
  });
  const [paid, free] = provider.models;
  assert.equal(paid.priceIn, 0.84);
  assert.equal(paid.priceOut, 2.64);
  assert.equal(free.promoFree, true);
});

test('cross-channel docs.from is metadata-only and never writes prices', async () => {
  const provider = providerWith([{ id: 'fixture/model' }], { type: 'modelsapi', url: 'https://other.test/v1', from: 'other' });
  const r = await syncProviderDocs(provider, () => {}, {
    fetchDoc: async () => JSON.stringify({ data: [{ id: 'fixture/model', pricing: { prompt: 9, completion: 9 } }] }),
  });
  assert.equal(r.metadataOnly, true);
  assert.equal(r.priceWritesBlocked, true);
  assert.equal(provider.models[0].priceIn, undefined);
});