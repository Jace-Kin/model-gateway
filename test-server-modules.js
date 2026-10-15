'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { calcCostResult, calcCostUsd } = require('./lib/server/cost');
const { createReplayStore, redactReplay } = require('./lib/server/replay-store');
const { createResponseCache, makeCacheKey } = require('./lib/server/response-cache');
const { jsonHeaders, json, readBody, maskKey, safeEqual, isLocal } = require('./lib/server/http');
const { normalizeUsage } = require('./lib/upstream');
const {
  adminTokenFingerprint,
  listTokensForAdmin,
  buildStats,
} = require('./lib/server/admin-projections');

test('cost projection preserves special, free, unknown and token billing modes', () => {
  assert.deepEqual(calcCostResult({ model: { billingMode: 'modelscope-magicube' } }, 100, 200), {
    usd: 0,
    known: false,
    billingMode: 'modelscope-magicube',
  });
  assert.deepEqual(calcCostResult({ free: true, model: {} }, 100, 200), {
    usd: 0,
    known: true,
    billingMode: 'free',
  });
  assert.deepEqual(calcCostResult({ model: {} }, 100, 200), {
    usd: 0,
    known: false,
    billingMode: 'no-public-price',
  });
  const entry = { model: { priceIn: 1, priceOut: 3 } };
  assert.equal(calcCostUsd(entry, 1_000_000, 500_000), 2.5);
  const plain = calcCostResult(entry, 1_000_000, 500_000);
  assert.equal(plain.billingMode, 'token');
  assert.equal(plain.known, true);
  assert.deepEqual(plain.breakdown, {
    uncachedIn: 1_000_000, cachedRead: 0, cacheWrite5m: 0, cacheWrite1h: 0,
    plainOut: 500_000, reasoning: 0,
  });
  assert.equal(plain.rates, null, '未用到缓存维度时不暴露费率');
});

test('cost engine bills cache read, cache write and reasoning on separate rates', () => {
  const entry = { model: { priceIn: 4, priceOut: 12 } };
  // 1M 总输入 = 500k 未缓存 + 400k 缓存读 + 100k 缓存写(5m)；1M 总输出 = 800k 普通 + 200k 推理
  const r = calcCostResult(entry, {
    tokensIn: 1_000_000, tokensOut: 1_000_000,
    uncachedIn: 500_000, cachedRead: 400_000, cacheWrite5m: 100_000, cacheWrite1h: 0,
    reasoning: 200_000, estimated: false,
  });
  // 未缓存 0.5M×4=2.0；缓存读 0.4M×0.4=0.16；写 0.1M×5=0.5；普通输出 0.8M×12=9.6；推理 0.2M×12=2.4
  assert.equal(Math.round(r.usd * 1e6) / 1e6, 14.66);
  assert.ok(r.rates, '用到缓存维度时应暴露费率');
  assert.equal(r.breakdown.plainOut, 800_000);
  assert.equal(r.breakdown.reasoning, 200_000);
});

test('cost engine clamps cached read to total input (invariant guard)', () => {
  // 上游若给出 缓存读 > 总输入（符号错误），必须夹紧而不是算出负成本
  const r = calcCostResult({ model: { priceIn: 1, priceOut: 1 } }, {
    tokensIn: 100, tokensOut: 0, cachedRead: 900, uncachedIn: 0,
  });
  assert.equal(r.breakdown.cachedRead, 100);
  assert.ok(r.usd >= 0, '成本不得为负');
});

test('usage normalization handles OpenAI, Anthropic and Gemini semantics', () => {
  const { normalizeUsage } = require('./lib/upstream');

  // OpenAI：prompt_tokens 已含 cached，completion_tokens 已含 reasoning
  const oai = normalizeUsage({
    prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500,
    prompt_tokens_details: { cached_tokens: 200 },
    completion_tokens_details: { reasoning_tokens: 100 },
  });
  assert.equal(oai.tokensIn, 1000);
  assert.equal(oai.tokensOut, 500);
  assert.equal(oai.cachedRead, 200);
  assert.equal(oai.uncachedIn, 800);
  assert.equal(oai.reasoning, 100);

  // Anthropic：input_tokens 不含缓存 → 总输入需加回
  const ant = normalizeUsage({
    input_tokens: 300, output_tokens: 200,
    cache_read_input_tokens: 400,
    cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 25 },
  });
  assert.equal(ant.tokensIn, 300 + 400 + 75);
  assert.equal(ant.cachedRead, 400);
  assert.equal(ant.cacheWrite5m, 50);
  assert.equal(ant.cacheWrite1h, 25);
  assert.equal(ant.cacheWrite, 75);

  // Gemini：prompt 不含 cached，candidates 不含 thoughts
  const gem = normalizeUsage({
    promptTokenCount: 200, candidatesTokenCount: 150,
    thoughtsTokenCount: 80, cachedContentTokenCount: 60,
  });
  assert.equal(gem.tokensIn, 260);
  assert.equal(gem.tokensOut, 230);
  assert.equal(gem.reasoning, 80);
  assert.equal(gem.cachedRead, 60);

  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({ foo: 1 }), null);
});

test('include_usage is injected for streaming unless client set it explicitly', () => {
  const { ensureIncludeUsage } = require('./lib/upstream');
  // 非流式不动
  assert.deepEqual(ensureIncludeUsage({ model: 'm' }), { model: 'm' });
  // 流式缺省 → 注入
  assert.equal(ensureIncludeUsage({ model: 'm', stream: true }).stream_options.include_usage, true);
  // 保留已有 stream_options
  const keep = ensureIncludeUsage({ stream: true, stream_options: { other: 1 } });
  assert.equal(keep.stream_options.include_usage, true);
  assert.equal(keep.stream_options.other, 1);
  // 客户端显式 false 不覆盖
  assert.equal(
    ensureIncludeUsage({ stream: true, stream_options: { include_usage: false } }).stream_options.include_usage,
    false
  );
});

test('replay redaction and storage retain bounded non-secret projections', () => {
  const redacted = redactReplay({
    authorization: 'hidden',
    nested: { api_key: 'hidden', text: 'kept' },
    items: Array.from({ length: 105 }, (_, index) => index),
  });
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.nested.api_key, '[REDACTED]');
  assert.equal(redacted.nested.text, 'kept');
  assert.equal(redacted.items.length, 100);

  const config = {
    gateway: {
      replay: true,
      maxReplayEntryBytes: 200,
      maxReplayTotalBytes: 500,
    },
  };
  const store = createReplayStore({ getConfig: () => config });
  store.store(10, { password: 'hidden', prompt: 'x'.repeat(250) }, 'world');
  assert.equal(store.available('10'), true);
  assert.equal(store.get(10).request.password, '[REDACTED]');
  assert.equal(store.get(10).truncated, true);
  const snapshot = store.snapshot();
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.entries, 1);
  assert.equal(snapshot.truncatedEntries, 1);
  assert.equal(snapshot.retention, 'memory');
  assert.equal(snapshot.streamReplaySupported, true);
});

test('response cache keys ignore config generation, isolate token scope and track LRU stats', () => {
  const payload = { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hello' }] };
  const restricted = { id: 'token-a', allowedModels: ['z', 'a'] };
  assert.equal(makeCacheKey('auto', payload, null), makeCacheKey('auto', payload, null));
  assert.equal(makeCacheKey('auto', payload, restricted), makeCacheKey('auto', payload, { ...restricted, allowedModels: ['a', 'z'] }));
  assert.notEqual(makeCacheKey('auto', payload, null), makeCacheKey('auto', payload, restricted));

  let now = 1000;
  let generation = 1;
  const cache = createResponseCache({
    getConfig: () => ({ gateway: { cache: true, maxCacheEntryBytes: 100 } }),
    getGeneration: () => generation,
    now: () => now,
    maxEntries: 2,
  });
  const key = cache.makeKey('auto', payload, null);
  cache.set(key, { ok: true }, { provider: 'fixture', model: 'model', tokensIn: 1, tokensOut: 2 });
  generation = 2;
  assert.equal(cache.get(key).data.ok, true);
  assert.deepEqual(cache.statsSnapshot(), { hits: 1, misses: 0, stores: 1, expired: 0, evictions: 0, oversizeRejected: 0 });
  const snapshot = cache.snapshot();
  assert.equal(snapshot.generation, 2);
  assert.equal(snapshot.samples, 1);
  assert.equal(snapshot.hitRate, 1);

  now += 24 * 60 * 60 * 1000 + 1;
  assert.equal(cache.get(key), null);
  assert.equal(cache.snapshot().expired, 1);
});

test('http helpers preserve JSON headers, body limits, masking and local checks', async () => {
  const adminHeaders = jsonHeaders({ req: { url: '/admin/api/state' } });
  assert.equal(adminHeaders['Cache-Control'], 'no-store');
  assert.equal(jsonHeaders({ req: { url: '/health' } })['Cache-Control'], undefined);

  const response = {
    req: { url: '/admin/api/runtime' },
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
  json(response, 200, { ok: true });
  assert.equal(response.status, 200);
  assert.equal(response.body, '{"ok":true}');
  assert.equal(response.headers['Content-Type'], 'application/json; charset=utf-8');

  const request = new PassThrough();
  const bodyPromise = readBody(request, 5);
  request.end('1234');
  assert.equal((await bodyPromise).toString(), '1234');

  assert.equal(maskKey(''), '');
  assert.equal(maskKey('short'), 'sho****');
  assert.equal(maskKey('1234567890abcdef'), '123456****cdef');
  assert.equal(safeEqual('same', 'same'), true);
  assert.equal(safeEqual('same', 'different'), false);
  assert.equal(isLocal({ socket: { remoteAddress: '127.0.0.1' } }), true);
  assert.equal(isLocal({ socket: { remoteAddress: '192.0.2.1' } }), false);
});

test('admin token fingerprint and projections are deterministic and free of I/O', () => {
  const fingerprint = adminTokenFingerprint('admin-token-fixture');
  assert.equal(fingerprint.length, 64);
  assert.equal(fingerprint, adminTokenFingerprint('admin-token-fixture'));

  const tokens = [{
    id: 'token-a', name: 'primary', key: '1234567890abcdef', enabled: true, allowedModels: ['model'],
  }];
  const projected = listTokensForAdmin(tokens, () => ({ total: { calls: 2, tokensIn: 3, tokensOut: 4, errors: 0, usd: 0.1 } }));
  assert.equal(projected[0].keyMasked, '123456****cdef');
  assert.equal(projected[0].used.calls, 2);

  const today = new Date().toISOString().slice(0, 10);
  const stats = buildStats({
    days: { [today]: { fixture: { calls: 2, errors: 1, tokensIn: 3, tokensOut: 4, usd: 0.1 } } },
    history: [
      { ok: true, used: 'fixture/model', taskType: 'chat', latencyMs: 10, tokensIn: 1, tokensOut: 2 },
      { ok: false, used: 'fixture/model', taskType: 'chat', latencyMs: 20, tokensIn: 2, tokensOut: 1 },
    ],
  }, projected);
  assert.equal(stats.today.successRate, 50);
  assert.equal(stats.models[0].calls, 2);
  assert.equal(stats.tasks.chat, 2);
  assert.equal(stats.tokens[0].used.calls, 2);
});

test('normalizeUsage clamps negatives, fills missing sides and passes through metadata', () => {
  // 负数夹紧：负 token 不应进入账单
  assert.deepEqual(normalizeUsage({ prompt_tokens: -10, completion_tokens: 20 }), {
    tokensIn: 0, tokensOut: 20, uncachedIn: 0, cachedRead: 0, cacheWrite5m: 0, cacheWrite1h: 0,
    cacheWrite: 0, reasoning: 0, serviceTier: null, inferenceGeo: null, estimated: false,
    cacheHitRate: 0,
  });
  // 仅 prompt_tokens（无 completion）→ 输出 0，不报错
  const onlyPrompt = normalizeUsage({ prompt_tokens: 100 });
  assert.equal(onlyPrompt.tokensIn, 100);
  assert.equal(onlyPrompt.tokensOut, 0);
  // 缓存读 > 总输入 → uncachedIn 夹紧为 0（防止符号错误进账）
  const overCached = normalizeUsage({ prompt_tokens: 5, prompt_tokens_details: { cached_tokens: 50 } });
  assert.equal(overCached.cachedRead, 50);
  assert.equal(overCached.uncachedIn, 0);
  // service_tier / inference_geo 透传
  const meta = normalizeUsage({ prompt_tokens: 1, completion_tokens: 2, service_tier: 'flex', inference_geo: 'us' });
  assert.equal(meta.serviceTier, 'flex');
  assert.equal(meta.inferenceGeo, 'us');
});

test('normalizeUsage handles Anthropic cache semantics and Gemini reasoning', () => {
  // Anthropic：input_tokens 不含缓存部分，总输入 = input + cache_read + cache_write
  const anthropic = normalizeUsage({
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 4,
    cache_creation: { ephemeral_1h_input_tokens: 2 },
  });
  assert.equal(anthropic.tokensIn, 10 + 4 + 2);
  assert.equal(anthropic.cachedRead, 4);
  assert.equal(anthropic.cacheWrite1h, 2);
  assert.equal(anthropic.cacheWrite, 2);
  // Gemini：candidatesTokenCount 不含 thoughts，需加上
  const gemini = normalizeUsage({ promptTokenCount: 7, candidatesTokenCount: 5, thoughtsTokenCount: 2 });
  assert.equal(gemini.tokensIn, 7);
  assert.equal(gemini.tokensOut, 7);
  assert.equal(gemini.reasoning, 2);
  // 未知结构 → null
  assert.equal(normalizeUsage({}), null);
  assert.equal(normalizeUsage(null), null);
});
