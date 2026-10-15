'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { callUpstream, readErrorDetail, tapSSEUsage } = require('./lib/upstream');

function transformWith(transform, input) {
  return new Promise((resolve, reject) => {
    const output = [];
    const chunks = Array.isArray(input) ? input : [input];
    transform.on('data', (chunk) => output.push(chunk));
    transform.on('error', reject);
    transform.on('end', () => resolve(Buffer.concat(output).toString('utf8')));
    for (const chunk of chunks) transform.write(chunk);
    transform.end();
  });
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

function localEntry(baseURL) {
  return {
    model: { id: 'local-model' },
    provider: {
      type: 'api',
      name: 'local-fake',
      baseURL,
      apiKey: 'local-test-key',
    },
  };
}

test('tapSSEUsage recognizes usage and [DONE] across fragmented chunks and at EOF', async () => {
  const events = [];
  const usageEvent = `data: ${JSON.stringify({ usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } })}\n\n`;
  const tap = tapSSEUsage((event) => events.push(event), { maxSseLineBytes: 256 });

  const output = await transformWith(
    tap,
    [
      usageEvent.slice(0, 20),
      usageEvent.slice(20),
      'data: [DO',
      'NE]\n\n',
      'data: [DONE]',
    ].join(''),
  );

  assert.equal(output, `${usageEvent}data: [DONE]\n\ndata: [DONE]`);
  // usage 事件：真实 usage 归一后放在 usage 字段下（不再摊平成 tokensIn/tokensOut）
  const usageEv = events.find((e) => e.usage);
  assert.ok(usageEv, '应产出 usage 事件');
  assert.equal(usageEv.usage.tokensIn, 3);
  assert.equal(usageEv.usage.tokensOut, 5);
  assert.equal(usageEv.usage.estimated, false);
  // 流式保真指标随事件下发
  assert.equal(usageEv.chunkCount, 0);
  assert.equal(usageEv.sawDone, false);
  assert.equal(usageEv.ttfbMs, null);
  // [DONE] 事件带 sawDone 与分片计数
  const doneEvents = events.filter((e) => e.done === true);
  assert.equal(doneEvents.length, 2);
  assert.equal(doneEvents[0].sawDone, true);
  assert.ok('chunkCount' in doneEvents[0], 'done 事件应带 chunkCount');
  assert.equal(doneEvents.some((e) => e.truncated === true), false, '收到 [DONE] 不应标记截断');
});

test('tapSSEUsage reports truncation when the stream ends before [DONE]', async () => {
  const events = [];
  const tap = tapSSEUsage((event) => events.push(event), { maxSseLineBytes: 256 });
  await transformWith(
    tap,
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: { content: 'there' } }] })}`,
  );
  const last = events[events.length - 1];
  assert.equal(last.truncated, true, '未见 [DONE] 的 EOF 应标记截断');
  assert.equal(last.sawDone, false);
  assert.equal(last.chunkCount, 2, '两个内容分片都应计数');
  assert.ok(last.ttfbMs != null, '应测得首字节延迟');
});

test('tapSSEUsage reads Gemini-style usageMetadata', async () => {
  const events = [];
  const tap = tapSSEUsage((event) => events.push(event), { maxSseLineBytes: 512 });
  const line = `data: ${JSON.stringify({
    model: 'gemini-2.5-flash',
    usageMetadata: {
      promptTokenCount: 200, candidatesTokenCount: 150,
      thoughtsTokenCount: 80, cachedContentTokenCount: 60,
    },
  })}\n\n`;
  await transformWith(tap, line);
  const ev = events.find((e) => e.usage);
  assert.ok(ev, '应解析 usageMetadata');
  assert.equal(ev.usage.tokensIn, 260, 'Gemini: prompt 不含 cached，总输入需加回');
  assert.equal(ev.usage.tokensOut, 230, 'Gemini: candidates 不含 thoughts');
  assert.equal(ev.usage.reasoning, 80);
  assert.equal(ev.resolvedModel, 'gemini-2.5-flash');
});

test('tapSSEUsage errors when an unterminated SSE line exceeds the configured buffer limit', async () => {
  const tap = tapSSEUsage(() => {}, { maxSseLineBytes: 32 });
  await assert.rejects(
    transformWith(tap, `data: ${'x'.repeat(64)}`),
    /SSE 事件超过大小限制/,
  );
});

test('callUpstream passes AbortSignal to a local fake request', async () => {
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const server = http.createServer((req) => {
    requestStarted();
    req.resume();
  });
  const baseURL = await listen(server);
  const controller = new AbortController();

  try {
    const pending = callUpstream(
      localEntry(baseURL),
      { messages: [{ role: 'user', content: 'hello' }] },
      { signal: controller.signal, timeoutMs: 30000 },
    );
    await started;
    controller.abort();
    await assert.rejects(pending, (error) => error.name === 'AbortError' || /abort/i.test(error.message));
  } finally {
    await close(server);
  }
});

test('readErrorDetail enforces a local fake response byte limit after callUpstream', async () => {
  const oversized = 'E'.repeat(256);
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(oversized);
  });
  const baseURL = await listen(server);

  try {
    const response = await callUpstream(
      localEntry(baseURL),
      { messages: [{ role: 'user', content: 'hello' }] },
      { timeoutMs: 30000 },
    );
    assert.equal(response.statusCode, 500);
    const detail = await readErrorDetail(response, 16);
    assert.equal(detail, 'E'.repeat(16));
  } finally {
    await close(server);
  }
});

test('non-streaming success responses remain guarded by the configured byte ceiling', () => {
  const source = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.match(source, /const maxResponseBytes = cfg\.gateway\.maxResponseBytes/);
  // 超限时销毁上游流，避免 keepAlive socket 带着未读数据滞留
  assert.match(source, /if \(responseBytes > maxResponseBytes\) \{\s*upstream\.destroy\(\);/);
});
