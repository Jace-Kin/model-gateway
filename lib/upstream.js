'use strict';
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { Transform } = require('stream');
const anthropic = require('./anthropic');
const oauth = require('./oauth');

// ============ HTTP 连接池（keep-alive） ============
// 按 origin（协议+主机+端口）缓存 keepAlive Agent，复用 TCP+TLS 连接，
// 避免每个请求重握手（30~80ms 量级）。maxSockets 取渠道并发上限，留 2 倍余量。
const agentPool = new Map();
const DEFAULT_MAX_SOCKETS = 16;

function getAgent(u, provider) {
  const isHttps = u.protocol === 'https:';
  const port = u.port || (isHttps ? 443 : 80);
  const key = `${u.protocol}//${u.hostname}:${port}`;
  let agent = agentPool.get(key);
  if (agent) return agent;
  const maxSockets = Math.max(4, (Number(provider && provider.maxConcurrent) || 4) * 2 || DEFAULT_MAX_SOCKETS);
  const mod = isHttps ? https : http;
  agent = new mod.Agent({
    keepAlive: true,
    maxSockets,
    maxFreeSockets: Math.min(4, maxSockets),
    keepAliveMsecs: 30000,
    timeout: 120000,
  });
  agentPool.set(key, agent);
  return agent;
}

function destroyAgents() {
  for (const agent of agentPool.values()) {
    try { agent.destroy(); } catch (_) {}
  }
  agentPool.clear();
}

process.once('exit', destroyAgents);

// 上游调用：把 OpenAI 兼容请求转发到目标供应商
// 返回上游响应流（IncomingResponse）
async function callUpstream(entry, payload, opts = {}) {
  // 订阅账号（OAuth）渠道：请求翻译成 Anthropic Messages，响应（JSON/SSE）包装回 OpenAI 形态，
  // 下游消费管道（tapSSEUsage / 客户端转发）无感知
  if (entry.provider.type === 'oauth' && entry.provider.subKind !== 'bigmodel') return callAnthropicUpstream(entry, payload, opts);
  // bigmodel 订阅（GLM Coding Plan）：Key 制订阅，OpenAI 兼容协议直走通用转发，无需翻译

  const base = normalizeBase(entry.provider.baseURL);
  const kind = opts.kind || 'chat';
  const subPath = kind === 'embeddings' ? '/embeddings' : '/chat/completions';
  const url = base + subPath;

  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  // 关键：把请求中的 model（可能是 "auto"）替换为链路中当前目标的真实模型名
  const body = JSON.stringify({ ...payload, model: entry.model.id });

  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Authorization: `Bearer ${opts.apiKeyOverride || entry.provider.apiKey}`,
  };
  // OpenRouter 推荐头
  if (entry.provider.name === 'openrouter') {
    headers['HTTP-Referer'] = `http://localhost:${opts.localPort || 8787}`;
    headers['X-Title'] = 'model-gateway';
  }

  return new Promise((resolve, reject) => {
    const reqMod = isHttps ? https : http;
    const req = reqMod.request(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers,
        timeout: opts.timeoutMs || 120000,
        signal: opts.signal,
        agent: getAgent(u, entry.provider),
      },
      (res) => resolve(res)
    );
    req.on('timeout', () => req.destroy(new Error('上游请求超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// 订阅渠道：Anthropic Messages 调用 + 响应形态包装；401 时强制刷新 token 重试一次
async function callAnthropicUpstream(entry, payload, opts = {}, retried = false) {
  const { accessToken } = await oauth.ensureFreshToken(entry.provider, {
    force: retried,
    key: entry.provider.name,
    onTokenRefreshed: opts.onTokenRefreshed,
  });
  const isStream = !!payload.stream;
  const anthropicPayload = anthropic.translateRequestToAnthropic({ ...payload, model: entry.model.id });
  const body = JSON.stringify(anthropicPayload);
  const base = normalizeBase(entry.provider.baseURL || 'https://api.anthropic.com');
  const u = new URL(base + '/v1/messages');
  const isHttps = u.protocol === 'https:';
  const reqMod = isHttps ? https : http;

  const raw = await new Promise((resolve, reject) => {
    const req = reqMod.request(
      {
        hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), path: u.pathname, method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          ...oauth.anthropicHeaders(accessToken, isStream ? { Accept: 'text/event-stream' } : {}),
        },
        timeout: opts.timeoutMs || 120000,
        signal: opts.signal,
        agent: getAgent(u, entry.provider),
      },
      (res) => resolve(res)
    );
    req.on('timeout', () => req.destroy(new Error('订阅渠道上游请求超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });

  // 错误响应：翻译成 OpenAI 错误体（客户端/诊断管道按 OpenAI 语义处理）
  if (raw.statusCode >= 400) {
    // 401 = token 失效：强制刷新后重试一次（refreshToken 有效即可自愈）
    if (raw.statusCode === 401 && !retried) {
      raw.resume(); // 丢弃错误体
      return callAnthropicUpstream(entry, payload, opts, true);
    }
    const wrap = new Transform({ transform(c, _e, cb) { cb(null, c); } });
    let buf = '';
    wrap.setEncoding = () => {};
    raw.on('data', (c) => { buf += c.toString('utf-8'); });
    raw.on('end', () => {
      let j = null; try { j = JSON.parse(buf); } catch (_) {}
      wrap.push(JSON.stringify(anthropic.translateErrorToOpenAI(j, raw.statusCode)));
      wrap.end();
    });
    // 保留原状态码供调用方判定（401 触发凭据失效处理）
    wrap.statusCode = raw.statusCode;
    wrap.headers = raw.headers;
    return wrap;
  }

  // 流式：Anthropic SSE → OpenAI chunk SSE
  if (isStream) {
    const wrap = new Transform({ transform(c, _e, cb) { cb(null, c); } });
    wrap.statusCode = raw.statusCode;
    wrap.headers = { ...raw.headers, 'content-type': 'text/event-stream' };
    raw.pipe(anthropic.anthropicSSEToOpenAI(entry.model.id)).pipe(wrap);
    return wrap;
  }

  // 非流式：JSON → OpenAI JSON
  const buf = await new Promise((resolve, reject) => {
    const chunks = [];
    raw.on('data', (c) => chunks.push(c));
    raw.on('end', () => resolve(Buffer.concat(chunks)));
    raw.on('error', reject);
  });
  let anthropicJson = null;
  try { anthropicJson = JSON.parse(buf.toString('utf-8')); } catch (_) {}
  const openaiJson = anthropicJson ? anthropic.translateResponseToOpenAI(anthropicJson, entry.model.id) : { error: { message: '订阅渠道响应解析失败' } };
  const out = JSON.stringify(openaiJson);
  const wrap = new Transform({ transform(c, _e, cb) { cb(null, c); } });
  wrap.statusCode = raw.statusCode;
  wrap.headers = { ...raw.headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(out)) };
  wrap.push(out);
  wrap.end();
  return wrap;
}

// 兼容历史配置：baseURL 末尾带 /chat/completions 或多余斜杠的，统一归一到干净 base
function normalizeBase(baseURL) {
  let b = String(baseURL || '').replace(/\/+$/, '');
  b = b.replace(/\/chat\/completions$/i, '');
  return b;
}

// 从上游错误响应中提取诊断信息
async function readErrorDetail(res, limit = 1024 * 1024) {
  try {
    const chunks = [];
    let size = 0;
    for await (const c of res) {
      size += c.length;
      if (size > limit) {
        chunks.push(c.subarray(0, Math.max(0, c.length - (size - limit))));
        res.destroy(); // 销毁底层流，避免 keepAlive socket 残留未读数据
        break;
      }
      chunks.push(c);
    }
    const text = Buffer.concat(chunks).toString('utf-8');
    try {
      const j = JSON.parse(text);
      return j.error?.message || j.message || text.slice(0, 300);
    } catch (_) {
      return text.slice(0, 300);
    }
  } catch (_) {
    return '(无响应体)';
  }
}

// ============ usage 完整解构 ============
// 各家语义不同，必须归一后才能计费：
//   OpenAI   : prompt_tokens 已含 cached_tokens；completion_tokens 已含 reasoning_tokens
//   Anthropic: input_tokens 不含 cache_read/cache_creation；output_tokens 已含 thinking
//   Gemini   : promptTokenCount 不含 cachedContentTokenCount；candidatesTokenCount 不含 thoughtsTokenCount
// 归一后统一语义：tokensIn/tokensOut 为"总账"（含缓存与思维链），其余为拆分维度。
function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;

  // --- OpenAI 兼容（含多数中转站） ---
  if (typeof usage.prompt_tokens === 'number' || typeof usage.completion_tokens === 'number') {
    const prompt = usage.prompt_tokens || 0;
    const completion = usage.completion_tokens || 0;
    const details = usage.prompt_tokens_details || {};
    const cDetails = usage.completion_tokens_details || {};
    // OpenAI 语义：prompt_tokens 已含 cached_tokens，completion_tokens 已含 reasoning_tokens
    const cachedRead = Number(details.cached_tokens) || 0;
    const reasoning = Number(cDetails.reasoning_tokens) || 0;
    return finalizeUsage({
      tokensIn: prompt,
      tokensOut: completion,
      cachedRead,
      reasoning,
      uncachedIn: Math.max(0, prompt - cachedRead),
      serviceTier: usage.service_tier,
      inferenceGeo: usage.inference_geo,
    });
  }

  // --- Anthropic 原生 ---
  if (typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number') {
    const input = usage.input_tokens || 0;
    const output = usage.output_tokens || 0;
    const cachedRead = Number(usage.cache_read_input_tokens) || 0;
    const creation = usage.cache_creation || {};
    const write5m = Number(creation.ephemeral_5m_input_tokens) || 0;
    const write1h = Number(creation.ephemeral_1h_input_tokens) || 0;
    const cacheWrite = write5m + write1h;
    // Anthropic 语义：input_tokens 不含缓存部分 → 总输入 = input + 缓存读 + 缓存写
    return finalizeUsage({
      tokensIn: input + cachedRead + cacheWrite,
      tokensOut: output,
      cachedRead,
      cacheWrite5m: write5m,
      cacheWrite1h: write1h,
      uncachedIn: input,
      reasoning: 0, // Anthropic 的 thinking 已含在 output_tokens 内
      serviceTier: usage.service_tier,
      inferenceGeo: usage.inference_geo,
    });
  }

  // --- Gemini 原生 ---
  if (typeof usage.promptTokenCount === 'number' || typeof usage.candidatesTokenCount === 'number') {
    const prompt = usage.promptTokenCount || 0;
    const completion = usage.candidatesTokenCount || 0;
    const thoughts = Number(usage.thoughtsTokenCount) || 0;
    const cached = Number(usage.cachedContentTokenCount) || 0;
    // Gemini 语义：promptTokenCount 不含 cached；candidatesTokenCount 不含 thoughts
    return finalizeUsage({
      tokensIn: prompt + cached,
      tokensOut: completion + thoughts,
      cachedRead: cached,
      reasoning: thoughts,
      uncachedIn: prompt,
      serviceTier: usage.service_tier,
      inferenceGeo: usage.inference_geo,
    });
  }

  return null;
}

// 不变量断言 + 字段归一：防止"缓存读 > 总输入"这类符号错误悄悄进账
function finalizeUsage(raw) {
  const out = {
    tokensIn: Math.max(0, raw.tokensIn || 0),
    tokensOut: Math.max(0, raw.tokensOut || 0),
    uncachedIn: raw.uncachedIn != null ? Math.max(0, raw.uncachedIn) : null,
    cachedRead: Math.max(0, raw.cachedRead || 0),
    cacheWrite5m: Math.max(0, raw.cacheWrite5m || 0),
    cacheWrite1h: Math.max(0, raw.cacheWrite1h || 0),
    reasoning: Math.max(0, raw.reasoning || 0),
    serviceTier: raw.serviceTier || null,
    inferenceGeo: raw.inferenceGeo || null,
    estimated: false,
  };
  out.cacheWrite = out.cacheWrite5m + out.cacheWrite1h;
  out.uncachedIn = out.uncachedIn != null ? out.uncachedIn : Math.max(0, out.tokensIn - out.cachedRead - out.cacheWrite);
  out.cacheHitRate = (out.tokensIn + out.cacheWrite) > 0
    ? out.cachedRead / (out.tokensIn + out.cacheWrite)
    : 0;
  return out;
}

// 从完整 JSON 响应中提取 usage（无 usage 时按文本长度粗估并标记 usageSource）
function extractUsage(data, payload) {
  const direct = normalizeUsage(data && data.usage);
  if (direct) {
    if (data.service_tier) direct.serviceTier = data.service_tier;
    if (data.system_fingerprint) direct.systemFingerprint = data.system_fingerprint;
    if (data.model) direct.resolvedModel = data.model;
    return direct;
  }
  return {
    tokensIn: estimateTokens(JSON.stringify(payload?.messages || [])),
    tokensOut: estimateTokens(data?.choices?.[0]?.message?.content || ''),
    uncachedIn: estimateTokens(JSON.stringify(payload?.messages || [])),
    cachedRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0, reasoning: 0,
    cacheHitRate: 0,
    serviceTier: null, inferenceGeo: null, resolvedModel: null,
    estimated: true,
    usageSource: 'estimated',
  };
}

function estimateTokens(text) {
  if (!text) return 0;
  // 中英混合粗估：CJK 字符约 1 字/0.6 token，其余约 4 字符/token
  let cjk = 0;
  for (const ch of text) if (/[\u4e00-\u9fff\u3000-\u303f]/.test(ch)) cjk++;
  return Math.ceil(cjk * 0.6 + (text.length - cjk) / 4);
}

// 流式响应的 usage 抓取透传管：解析 SSE 行中的 usage 字段，内容原样转发
// 同时统计流式保真指标：首字节延迟(TTFB)、chunk 数、是否收到 [DONE]
function tapSSEUsage(onUsage, opts = {}) {
  let buf = '';
  const startedAt = opts.startedAt || Date.now();
  let firstChunkAt = null;
  let chunkCount = 0;
  let sawDone = false;

  const emit = (u) => { if (typeof onUsage === 'function') onUsage(u); };
  const consumeLine = (line) => {
    const s = line.trim();
    if (!s.startsWith('data:')) return;
    const data = s.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      sawDone = true;
      emit({ done: true, ttfbMs: firstChunkAt ? firstChunkAt - startedAt : null, chunkCount, sawDone: true });
      return;
    }
    let j;
    try { j = JSON.parse(data); } catch (_) { return; }
    // Gemini 原生 SSE：usage 在每个 chunk 里（累计值），且字段名不同
    const gemini = j.usageMetadata || null;
    const direct = gemini ? normalizeUsage(gemini) : normalizeUsage(j.usage);
    if (direct) {
      emit({
        usage: direct,
        ttfbMs: firstChunkAt ? firstChunkAt - startedAt : null,
        chunkCount, sawDone: false,
        resolvedModel: j.model || j.resolvedModel || null,
      });
      return;
    }
    // 任何带 choices 的 SSE 行都是真实分片（role-only / 空 delta 也计），
    // 首个此类行同时标记首字节到达
    if (Array.isArray(j.choices) && j.choices.length) {
      if (firstChunkAt == null) firstChunkAt = Date.now();
      chunkCount++;
      const deltaContent = j.choices[0]?.delta?.content;
      emit({
        deltaContent: typeof deltaContent === 'string' ? deltaContent : undefined,
        ttfbMs: firstChunkAt - startedAt,
        chunkCount, sawDone: false,
      });
      return;
    }
    if (firstChunkAt == null) {
      // usage-only 或其他无 choices 的首行也算首字节到达
      firstChunkAt = Date.now();
      emit({ ttfbMs: firstChunkAt - startedAt, chunkCount, sawDone: false, roleOnly: true });
    }
  };
  return new Transform({
    transform(chunk, _enc, cb) {
      buf += chunk.toString('utf-8');
      if (Buffer.byteLength(buf) > (opts.maxSseLineBytes || 1024 * 1024)) return cb(new Error('SSE 事件超过大小限制'));
      const lines = buf.split('\n');
      buf = lines.pop(); // 留下未完成的半行
      for (const line of lines) consumeLine(line);
      cb(null, chunk);
    },
    flush(cb) {
      if (buf) consumeLine(buf);
      buf = '';
      if (!sawDone) {
        emit({ done: false, truncated: true, ttfbMs: firstChunkAt ? firstChunkAt - startedAt : null, chunkCount, sawDone: false });
      }
      cb();
    },
  });
}

// 强制注入 stream_options.include_usage：OpenAI 兼容流式默认不返回 usage，
// 不注入就只能靠估算（既不准，也是配额逃逸面）。客户端显式写了 include_usage 的不覆盖。
function ensureIncludeUsage(payload) {
  if (!payload || !payload.stream) return payload;
  const has = payload.stream_options && typeof payload.stream_options === 'object';
  if (has && typeof payload.stream_options.include_usage === 'boolean') return payload;
  return { ...payload, stream_options: { ...(payload.stream_options || {}), include_usage: true } };
}

// 拉取供应商的真实模型列表（OpenAI 兼容 GET /models；Google 走 native 端点兜底）
function fetchModels(provider, timeoutMs = 20000) {
  const base = normalizeBase(provider.baseURL);
  const key = (provider.keys && provider.keys[0]) || provider.apiKey;

  const get = (url, authHeader) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = authHeader ? { Authorization: authHeader } : {};
    const req = (u.protocol === 'https:' ? https : http).request(
      {
        hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search, method: 'GET', headers, timeout: timeoutMs,
        agent: getAgent(u, provider),
      },
      (res) => resolve(res)
    );
    req.on('timeout', () => req.destroy(new Error('拉取模型列表超时')));
    req.on('error', reject);
    req.end();
  });

  const readAll = async (res, limit = 16 * 1024 * 1024) => {
    const chunks = [];
    let size = 0;
    for await (const c of res) {
      size += c.length;
      if (size > limit) throw new Error('模型列表响应超过大小限制');
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf-8');
  };

  return (async () => {
    // 1) OpenAI 兼容端点（Google 兼容层返回的 ID 带 "models/" 前缀，统一剥掉）
    try {
      const res = await get(`${base}/models`, `Bearer ${key}`);
      if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`模型列表 HTTP ${res.statusCode}`);
      const text = await readAll(res);
      const j = JSON.parse(text);
      if (Array.isArray(j.data)) {
        const createdMap = {};
        for (const m of j.data) {
          const id = String(m.id || '').replace(/^models\//, '');
          if (id && Number.isFinite(m.created)) createdMap[id] = m.created;
        }
        return {
          source: 'openai',
          models: j.data.map((m) => String(m.id || '').replace(/^models\//, '')).filter(Boolean),
          createdMap, // id → created(unix秒)，供模型同步落 releasedAt（调用方需自行识别占位符）
        };
      }
    } catch (_) { /* 落到 native 兜底 */ }
    // 2) Google native 端点
    if (/generativelanguage\.googleapis\.com/i.test(base)) {
      const nativeBase = base.replace(/\/openai$/i, '');
      const res = await get(`${nativeBase}/models?key=${encodeURIComponent(key)}`);
      const text = await readAll(res);
      const j = JSON.parse(text);
      if (Array.isArray(j.models)) {
        return {
          source: 'google-native',
          models: j.models
            .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
            .map((m) => String(m.name || '').replace(/^models\//, ''))
            .filter((id) => id && !/embedding|aqa|tts|image|audio|live/i.test(id)),
        };
      }
    }
    throw new Error('无法解析模型列表（上游不支持 /models 端点）');
  })();
}

module.exports = {
  callUpstream, readErrorDetail, extractUsage, estimateTokens, tapSSEUsage,
  fetchModels, normalizeUsage, ensureIncludeUsage,
};
