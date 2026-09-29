'use strict';
// model-gateway 核心逻辑测试（零依赖，node --test）
// 覆盖：Anthropic 协议互译 / OAuth 头与凭据判定 / 免费模型识别 / auto 变体排序
const test = require('node:test');
const assert = require('node:assert');
const anthropic = require('./lib/anthropic');
const oauth = require('./lib/oauth');
const { isFreeModel } = require('./lib/config');

// ---------- 协议互译 ----------
test('translateRequestToAnthropic: system 提取 + 消息顺序 + 参数映射', () => {
  const out = anthropic.translateRequestToAnthropic({
    model: 'claude-x',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: [{ type: 'text', text: 'q2' }] },
      { role: 'tool', content: 'tool result' }, // 工具消息翻译为 tool_result
    ],
    max_tokens: 77, temperature: 0.3, top_p: 0.9, stop: ['END'],
  });
  assert.equal(out.system, 'be brief');
  assert.equal(out.messages.length, 4);
  assert.equal(out.messages[0].role, 'user');
  assert.equal(out.messages[2].content[0].text, 'q2');
  assert.equal(out.messages[3].content[0].type, 'tool_result');
  assert.equal(out.max_tokens, 77);
  assert.equal(out.temperature, 0.3);
  assert.deepEqual(out.stop_sequences, ['END']);
  assert.ok(!out.stream);
});

test('translateRequestToAnthropic: system 数组拼接', () => {
  const out = anthropic.translateRequestToAnthropic({
    messages: [{ role: 'system', content: 'a' }, { role: 'system', content: 'b' }, { role: 'user', content: 'hi' }],
  });
  assert.equal(out.system, 'a\n\nb');
});

test('translateResponseToOpenAI: text/thinking/stop_reason/usage', () => {
  const out = anthropic.translateResponseToOpenAI({
    id: 'msg_9', content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: '答案' }],
    stop_reason: 'max_tokens', usage: { input_tokens: 11, output_tokens: 4 },
  }, 'claude');
  assert.equal(out.choices[0].message.content, '答案');
  assert.equal(out.choices[0].message.reasoning_content, '...');
  assert.equal(out.choices[0].finish_reason, 'length');
  assert.equal(out.usage.total_tokens, 15);
});

test('anthropicSSEToOpenAI: 完整事件流 → chunk 流 + usage 尾包 + [DONE]', async () => {
  const { anthropicSSEToOpenAI } = anthropic;
  const events = [
    'event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 7 } } }) + '\n\n',
    'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'think' } }) + '\n\n',
    'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } }) + '\n\n',
    'event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }) + '\n\n',
    'event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n',
  ].join('');
  const t = anthropicSSEToOpenAI('m');
  const out = [];
  t.on('data', (c) => out.push(c.toString()));
  await new Promise((res) => { t.on('end', res); t.end(events, 'utf-8'); });
  const chunks = out.join('').split('\n\n')
    .filter((x) => x.startsWith('data:') && x.trim() !== 'data: [DONE]')
    .map((x) => JSON.parse(x.slice(5).trim()));
  const last = chunks[chunks.length - 1];
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks.find((c) => c.choices[0].delta.content)?.choices[0].delta.content, 'hello');
  assert.equal(chunks.find((c) => c.choices[0].delta.reasoning_content)?.choices[0].delta.reasoning_content, 'think');
  assert.equal(last.choices[0].finish_reason, 'stop');
  assert.deepEqual(last.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
  assert.ok(out.join('').includes('[DONE]'));
});

test('translateErrorToOpenAI: 错误体翻译', () => {
  const e = anthropic.translateErrorToOpenAI({ error: { type: 'authentication_error', message: 'bad key' } }, 401);
  assert.equal(e.error.type, 'authentication_error');
  assert.equal(e.error.code, 401);
});

// ---------- OAuth ----------
test('anthropicHeaders: OAuth beta 头', () => {
  const h = oauth.anthropicHeaders('sk-oat-x');
  assert.equal(h.Authorization, 'Bearer sk-oat-x');
  assert.equal(h['anthropic-beta'], 'oauth-2025-04-20');
});

test('hasCredentials/expiryInfo', () => {
  assert.ok(oauth.hasCredentials({ oauth: { accessToken: 'a' } }));
  assert.ok(!oauth.hasCredentials({}));
  const e = oauth.expiryInfo({ oauth: { accessToken: 'a', expiresAt: Date.now() + 120000 } });
  assert.ok(e.expiresInMin > 0 && e.expiresInMin <= 2);
});

// ---------- 免费模型识别 ----------
test('isFreeModel: 显式标记 / :free / -free 后缀 / 已知免费前缀', () => {
  assert.equal(isFreeModel({ free: true }), true);
  assert.equal(isFreeModel({ free: false, id: 'x' }), false);
  assert.equal(isFreeModel({ id: 'google/gemma-4-31b-it:free' }), true);
  assert.equal(isFreeModel({ id: 'tencent/hy3-free' }), true);
  assert.equal(isFreeModel({ id: 'glm-4.7-flash' }), true);
  assert.equal(isFreeModel({ id: 'agnes-2.5-flash-x' }), true);
  assert.equal(isFreeModel({ id: 'glm-5.2' }), false);
});

test('isFreeModel: promoFree 优先', () => {
  assert.equal(isFreeModel({ promoFree: true, free: false }), true);
});
