'use strict';
// 高价值低覆盖模块的单元测试：鉴权/令牌范围、路由识别/难度、额度耗尽判定。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const tokens = require('./lib/tokens');
const { detectTaskType, detectDifficulty, extractText, isVisionRequest, buildChain, weightedShuffle, buildEmbeddingChain } = require('./lib/router');
const { isExhausted, isModelExhausted } = require('./lib/usage');

function cfgWith(overrides = {}) {
  return {
    gateway: { apiKey: 'sk-gateway-test-master-0123456789abcdef' },
    tokens: [],
    providers: [],
    chains: { general: [] },
    ...overrides,
  };
}

// ===================== tokens（鉴权 / 范围） =====================

test('authenticate accepts master key and rejects unknown/empty keys', () => {
  const cfg = cfgWith();
  assert.equal(tokens.authenticate(cfg, 'sk-gateway-test-master-0123456789abcdef').master, true);
  assert.equal(tokens.authenticate(cfg, 'wrong-key').status, 401);
  assert.equal(tokens.authenticate(cfg, '').status, 401);
  assert.equal(tokens.authenticate(cfg, undefined).status, 401);
});

test('authenticate enforces expiry, disabled, and scope fields on child tokens', () => {
  const cfg = cfgWith({ tokens: [
    { id: 'tk-ok', key: 'sk-gw-test-ok', name: 'ok', enabled: true },
    { id: 'tk-off', key: 'sk-gw-test-off', name: 'off', enabled: false },
    { id: 'tk-exp', key: 'sk-gw-test-exp', name: 'exp', enabled: true, expiresAt: '2020-01-01T00:00:00Z' },
  ] });
  assert.equal(tokens.authenticate(cfg, 'sk-gw-test-ok').token.id, 'tk-ok');
  // 已禁用令牌在 findToken 阶段即被过滤，返回 401 与未知 Key 不可区分（不泄露令牌存在性）
  assert.equal(tokens.authenticate(cfg, 'sk-gw-test-off').status, 401);
  // 已过期令牌可被找到，明确返回 403
  assert.equal(tokens.authenticate(cfg, 'sk-gw-test-exp').status, 403);
});

test('upsertToken creates, updates, dedupes keys, and validates quota/rpm/expiry', () => {
  const cfg = cfgWith();
  const created = tokens.upsertToken(cfg, { name: 'a', key: 'sk-gw-test-a', quotaType: 'requests', quotaLimit: 5, rpm: 10 });
  assert.ok(created.token.id.startsWith('tk-'));
  assert.equal(created.token.quotaLimit, 5);
  // 重复 key
  assert.equal(tokens.upsertToken(cfg, { name: 'b', key: 'sk-gw-test-a' }).error, '该密钥已存在');
  // 非法 quotaType / 负数 / 非法日期
  assert.match(tokens.upsertToken(cfg, { name: 'c', quotaType: 'bad' }).error, /quotaType/);
  assert.match(tokens.upsertToken(cfg, { name: 'd', quotaLimit: -1 }).error, /quotaLimit/);
  assert.match(tokens.upsertToken(cfg, { name: 'e', rpm: -1 }).error, /rpm/);
  assert.match(tokens.upsertToken(cfg, { name: 'f', expiresAt: 'not-a-date' }).error, /expiresAt/);
  // 更新已存在
  const updated = tokens.upsertToken(cfg, { id: created.token.id, name: 'renamed' });
  assert.equal(updated.token.name, 'renamed');
});

test('matchModelScope enforces provider wildcards and exact ids, with auto/unrestricted passthrough', () => {
  const t = { allowedModels: ['openrouter/*', 'zai/glm-5.2'] };
  assert.equal(tokens.matchModelScope(t, 'openrouter/any', 'openrouter'), true);
  assert.equal(tokens.matchModelScope(t, 'zai/glm-5.2', 'zai'), true);
  assert.equal(tokens.matchModelScope(t, 'zai/other', 'zai'), false);
  assert.equal(tokens.matchModelScope(t, 'auto', null), true);
  assert.equal(tokens.matchModelScope({ allowedModels: [] }, 'anything', null), true);
  assert.equal(tokens.matchModelScope(null, 'anything', null), true);
});

test('scopeToQualifiedIds expands wildcards over enabled providers only', () => {
  const cfg = cfgWith({ providers: [
    { name: 'openrouter', enabled: true, models: [{ id: 'a' }, { id: 'b' }] },
    { name: 'zai', enabled: false, models: [{ id: 'c' }] },
  ] });
  const set = tokens.scopeToQualifiedIds(cfg, { allowedModels: ['openrouter/*'] });
  assert.equal(set.has('openrouter/a'), true);
  assert.equal(set.has('openrouter/b'), true);
  assert.equal(set.has('zai/c'), false, 'disabled provider must not be included');
  assert.equal(tokens.scopeToQualifiedIds(cfg, { allowedModels: [] }), null, 'unrestricted returns null');
});

// ===================== router（识别 / 难度 / 链路） =====================

test('detectTaskType classifies by keywords and defaults to general', () => {
  assert.equal(detectTaskType('帮我搜索这个函数在哪里实现'), 'code_search');
  assert.equal(detectTaskType('做一次架构分析和重构设计'), 'architecture_analysis');
  assert.equal(detectTaskType('帮我润色一下文案，写一篇周报'), 'content_writing');
  assert.equal(detectTaskType('帮我看图并生成一张配图海报'), 'visual_task');
  assert.equal(detectTaskType('随便聊聊'), 'general');
  assert.equal(detectTaskType(''), 'general');
});

test('detectDifficulty returns hard/simple/std with hard winning ties', () => {
  assert.equal(detectDifficulty('帮我做架构分析并给出完整方案'), 'hard');
  assert.equal(detectDifficulty('帮我翻译成英文'), 'simple');
  assert.equal(detectDifficulty('今天天气怎么样'), 'std');
});

test('extractText joins string and array contents, isVisionRequest detects images', () => {
  const msgs = [
    { content: 'hello' },
    { content: [{ type: 'text', text: 'world' }, { type: 'text', text: '!' }] },
  ];
  assert.equal(extractText(msgs), 'hello\nworld\n!');
  assert.equal(extractText([{ content: 'x' }]), 'x');
  assert.equal(isVisionRequest([{ content: [{ type: 'image_url', image_url: { url: 'x' } }] }]), true);
  assert.equal(isVisionRequest([{ content: 'text' }]), false);
});

test('buildChain honors pinned model, vision filter, and allowedIds scope', () => {
  const p = (name, id, vision = false, type = 'chat') => ({ name, models: [{ id, vision, type }] });
  const cfg = { chains: { general: ['openrouter/chat-a', 'zai/chat-b'], code_search: ['openrouter/chat-a'] }, providers: [p('openrouter', 'chat-a', false), p('zai', 'chat-b', false), p('zai', 'vision-c', true)] };
  const index = { byQualified: new Map(), byPlain: new Map() };
  for (const prov of cfg.providers) for (const m of prov.models) {
    const e = { provider: prov, model: m, qualifiedId: prov.name + '/' + m.id, type: m.type || 'chat' };
    index.byQualified.set(e.qualifiedId, e);
    if (!index.byPlain.has(m.id)) index.byPlain.set(m.id, e);
  }
  // 钉定
  const pinned = buildChain('openrouter/chat-a', 'general', cfg, index);
  assert.equal(pinned[0].qualifiedId, 'openrouter/chat-a');
  // vision 过滤
  const vis = buildChain('auto', 'general', { ...cfg, chains: { general: ['zai/vision-c', 'openrouter/chat-a'] } }, index, { vision: true });
  assert.deepEqual(vis.map((e) => e.qualifiedId), ['zai/vision-c']);
  // allowedIds 过滤
  const scoped = buildChain('auto', 'general', cfg, index, { allowedIds: new Set(['zai/chat-b']) });
  assert.deepEqual(scoped.map((e) => e.qualifiedId), ['zai/chat-b']);
  // 未知模型抛错
  assert.throws(() => buildChain('nope/model', 'general', cfg, index), /未知模型/);
});

test('buildEmbeddingChain returns only embedding models and rejects non-embedding pin', () => {
  const cfg = { chains: { embedding: ['openrouter/emb'] }, providers: [
    { name: 'openrouter', enabled: true, models: [{ id: 'emb', type: 'embedding' }, { id: 'chat', type: 'chat' }] },
  ] };
  const index = { byQualified: new Map(), byPlain: new Map() };
  for (const prov of cfg.providers) for (const m of prov.models) {
    const e = { provider: prov, model: m, qualifiedId: prov.name + '/' + m.id, type: m.type };
    index.byQualified.set(e.qualifiedId, e);
    if (!index.byPlain.has(m.id)) index.byPlain.set(m.id, e);
  }
  const chain = buildEmbeddingChain('auto', cfg, index);
  assert.deepEqual(chain.map((e) => e.qualifiedId), ['openrouter/emb']);
  assert.throws(() => buildEmbeddingChain('openrouter/chat', cfg, index), /不是 embedding/);
});

test('weightedShuffle keeps every element and puts one pool member first', () => {
  const chain = [1, 2, 3, 4, 5].map((n) => ({ id: n, provider: { weight: 1 } }));
  const out = weightedShuffle(chain, 3);
  assert.equal(out.length, chain.length);
  assert.deepEqual([...out].map((e) => e.id).sort(), [1, 2, 3, 4, 5]);
  assert.equal(weightedShuffle([{ id: 1, provider: { weight: 1 } }], 3).length, 1);
});

// ===================== usage（额度耗尽判定） =====================

test('isExhausted respects freshness, kind, and remaining balance', () => {
  const now = Date.now();
  assert.equal(isExhausted({ ok: true, exhausted: true, checkedAt: now }), true);
  assert.equal(isExhausted({ ok: true, kind: 'credits', remaining: 0, checkedAt: now }), true);
  assert.equal(isExhausted({ ok: true, kind: 'usd', remaining: -1, checkedAt: now }), true);
  assert.equal(isExhausted({ ok: true, kind: 'credits', remaining: 5, checkedAt: now }), false);
  assert.equal(isExhausted({ ok: false, checkedAt: now }), false, 'failed probe is not exhausted');
  assert.equal(isExhausted({ ok: true, exhausted: true, checkedAt: now - 20 * 60000 }), false, 'stale probe is not exhausted');
});

test('isModelExhausted applies dailyCap only to free models and perModel caps per id', () => {
  const now = Date.now();
  const credits = { ok: true, kind: 'credits', dailyCap: 50, usedToday: 50, checkedAt: now };
  assert.equal(isModelExhausted(credits, 'openrouter/x', true), true, 'free model hits daily cap');
  assert.equal(isModelExhausted(credits, 'openrouter/x', false), false, 'paid model not blocked by free cap');
  const perModel = { ok: true, kind: 'requests', perModel: { 'gemini-2.5-pro': 10 }, perModelUsed: { 'gemini-2.5-pro': { calls: 10 } }, checkedAt: now };
  assert.equal(isModelExhausted(perModel, 'gemini-2.5-pro', false), true);
  assert.equal(isModelExhausted(perModel, 'gemini-other', false), false);
});
