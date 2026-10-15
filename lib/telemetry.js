'use strict';

// ============ OpenTelemetry GenAI 导出（OTLP/HTTP + JSON） ============
// 零依赖：Node 内置 fetch 手写 OTLP 编码。遵循 OTel GenAI 语义约定：
//   gen_ai.operation.name / gen_ai.provider.name / gen_ai.request.model
//   gen_ai.response.model / gen_ai.usage.{input,output}_tokens
//   gen_ai.client.operation.duration（该约定中唯一的 Required 信号）
// 隐私：默认不采集提示词/响应内容（与 OTel 默认一致）。
// 失败静默（只写网关日志），绝不阻塞请求链路。

const crypto = require('crypto');

const SPAN_KIND_CLIENT = 3;
const SPAN_KIND_INTERNAL = 1;

function toUnixNano(ms) {
  return String(BigInt(Math.round(ms)) * 1000000n);
}

function attr(key, value) {
  if (value == null) return null;
  const v = typeof value === 'string' || typeof value === 'boolean' ? { stringValue: String(value) } : { intValue: String(value) };
  return { key, value: v };
}

function attrs(obj) {
  return Object.entries(obj || {})
    .map(([k, v]) => attr(k, v))
    .filter(Boolean);
}

function createOtelExporter({ endpoint, headers = {}, serviceName = 'model-gateway', enabled = false, flushIntervalMs = 5000, maxBatch = 100 }) {
  let queue = [];
  let timer = null;
  let seq = 0;

  if (!enabled || !endpoint) {
    // 未启用：全部方法退化为 no-op，调用方无需分支
    return {
      enabled: false,
      recordSpan() {},
      recordHistogram() {},
      flush() {},
      close() {},
      stats: () => ({ enabled: false, queued: 0, sent: 0, dropped: 0 }),
    };
  }

  let sent = 0;
  let dropped = 0;

  const post = async (payload) => {
    const body = JSON.stringify(payload);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
        signal: AbortSignal.timeout(5000), // 端点黑盒时避免永久 pending / 悬挂连接
      });
      if (!res.ok) throw new Error(`OTLP ${res.status}`);
      sent++;
    } catch (e) {
      dropped++;
      // 静默：最多每 20 次打一条日志，避免刷屏
      if (dropped % 20 === 1) console.log(`⚠ OTel 导出失败: ${e.message}`);
    }
  };

  const drain = async () => {
    if (!queue.length) return;
    const batch = queue.splice(0, queue.length);
    // OTLP/HTTP JSON：resourceSpans[].scopeSpans[].spans
    const spans = batch.map((s) => ({
      traceId: s.traceId,
      spanId: s.spanId,
      name: s.name,
      kind: s.kind,
      startTimeUnixNano: toUnixNano(s.startMs),
      endTimeUnixNano: toUnixNano(s.endMs),
      attributes: attrs(s.attributes),
      status: { code: s.ok ? 1 : 2 }, // 1=OK, 2=ERROR
    }));
    await post({
      resourceSpans: [{
        resource: { attributes: attrs({ 'service.name': serviceName }) },
        scopeSpans: [{
          scope: { name: 'model-gateway', version: '2.0.0' },
          spans,
        }],
      }],
    });
  };

  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; drain(); }, flushIntervalMs);
    if (timer.unref) timer.unref();
  };

  const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');

  return {
    enabled: true,
    // 一次网关请求 = 一个 span
    recordSpan({
      name = 'chat model',
      traceId, spanId,
      startMs, endMs,
      provider, requestedModel, resolvedModel,
      tokensIn, tokensOut, cachedRead, reasoning,
      ok, error, stream, taskType, usageSource,
    }) {
      queue.push({
        traceId: traceId || randomHex(16),
        spanId: spanId || randomHex(8),
        name,
        kind: SPAN_KIND_CLIENT,
        startMs, endMs,
        ok,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': provider,
          'gen_ai.request.model': requestedModel,
          'gen_ai.response.model': resolvedModel,
          'gen_ai.request.stream': stream,
          'gen_ai.usage.input_tokens': tokensIn,
          'gen_ai.usage.output_tokens': tokensOut,
          'gen_ai.usage.cached_input_tokens': cachedRead,
          'gen_ai.usage.reasoning_tokens': reasoning,
          'gen_ai.usage.source': usageSource,
          'error.type': ok ? null : (error || 'error'),
          'model.gateway.task_type': taskType,
        },
      });
      if (queue.length >= maxBatch) drain();
      else schedule();
    },
    // 计数器类直方图占位（duration 已随 span 导出）
    recordHistogram() {},
    flush: drain,
    close() {
      if (timer) { clearTimeout(timer); timer = null; }
      drain();
    },
    stats: () => ({ enabled: true, queued: queue.length, sent, dropped }),
  };
}

module.exports = { createOtelExporter };
