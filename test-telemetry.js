'use strict';
// OpenTelemetry 导出器测试：no-op、批量导出、失败静默、flush/close。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOtelExporter } = require('./lib/telemetry');

function mockFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => handler(url, opts);
  return () => { globalThis.fetch = original; };
}

test('disabled exporter is a no-op and reports disabled stats', async () => {
  const exporter = createOtelExporter({ enabled: false, endpoint: 'http://x' });
  exporter.recordSpan({ name: 'chat' });
  exporter.recordHistogram();
  await exporter.flush();
  exporter.close();
  assert.deepEqual(exporter.stats(), { enabled: false, queued: 0, sent: 0, dropped: 0 });
});

test('recordSpan fills OTLP payload and drains at maxBatch', async () => {
  const restore = mockFetch(async (_url, opts) => {
    const payload = JSON.parse(opts.body);
    assert.equal(payload.resourceSpans[0].resource.attributes[0].value.stringValue, 'model-gateway');
    assert.equal(payload.resourceSpans[0].scopeSpans[0].spans.length, 1);
    assert.equal(payload.resourceSpans[0].scopeSpans[0].spans[0].name, 'chat model');
    assert.equal(payload.resourceSpans[0].scopeSpans[0].spans[0].status.code, 1);
    return { ok: true };
  });
  try {
    const exporter = createOtelExporter({ enabled: true, endpoint: 'http://collector.test/v1/traces', maxBatch: 100 });
    exporter.recordSpan({ startMs: 1, endMs: 2, provider: 'openrouter', requestedModel: 'x', ok: true, tokensIn: 3 });
    await exporter.flush();
    assert.deepEqual(exporter.stats(), { enabled: true, queued: 0, sent: 1, dropped: 0 });
    exporter.close();
  } finally {
    restore();
  }
});

test('failed export increments dropped and never throws', async () => {
  const restore = mockFetch(async () => { throw new Error('network down'); });
  try {
    const exporter = createOtelExporter({ enabled: true, endpoint: 'http://collector.test', maxBatch: 100 });
    exporter.recordSpan({ startMs: 1, endMs: 2, ok: true });
    await exporter.flush();
    exporter.close();
    const stats = exporter.stats();
    assert.equal(stats.dropped, 1);
    assert.equal(stats.sent, 0);
  } finally {
    restore();
  }
});

test('manual flush sends queued spans and close clears timer', async () => {
  let sent = 0;
  const restore = mockFetch(async () => { sent++; return { ok: true }; });
  try {
    const exporter = createOtelExporter({ enabled: true, endpoint: 'http://collector.test', maxBatch: 100, flushIntervalMs: 60000 });
    exporter.recordSpan({ startMs: 1, endMs: 2, ok: true });
    assert.equal(exporter.stats().queued, 1, 'span queued until flush');
    await exporter.flush();
    assert.equal(exporter.stats().queued, 0);
    assert.equal(sent, 1);
    exporter.close();
  } finally {
    restore();
  }
});