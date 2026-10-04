'use strict';
// OpenAI Chat Completions ↔ Anthropic Messages 协议互译（订阅账号渠道用）。
// 纯函数 + SSE Transform：上游收到 OpenAI 兼容请求，翻译成 Anthropic /v1/messages；
// 响应（JSON 或 SSE）翻译回 OpenAI chunk 流，下游管道（tapSSEUsage/客户端）无感知。

const { Transform } = require('stream');
const { StringDecoder } = require('string_decoder');

const STOP_REASON_MAP = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  refusal: 'stop',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
};

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    return part && (part.type === 'text' || part.type === 'input_text' || !part.type)
      ? (part.text || '')
      : '';
  }).join('');
}

function parseToolArguments(args) {
  if (args == null || args === '') return {};
  if (typeof args === 'object') return args;
  try {
    const parsed = JSON.parse(args);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : { value: parsed };
  } catch (_) {
    // Keep malformed arguments visible to the tool instead of crashing the gateway.
    return { value: args };
  }
}

function deterministicCallId(prefix, name, index) {
  const slug = String(name || 'tool').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'tool';
  return `${prefix}_${slug}_${index}`;
}

// cache_control 透传：Anthropic 的 prompt cache 靠它开启。
// 块级（content part 上的 cache_control）与顶层（消息级 automatic caching）两种形式都要保留，
// 否则扫描式转换会把缓存指令静默丢掉 —— 缓存写要 1.25×/2× 付费，丢指令等于白花钱。
function pickCacheControl(src) {
  if (!src || typeof src !== 'object') return undefined;
  const cc = src.cache_control;
  if (!cc || typeof cc !== 'object') return undefined;
  // 只透传 Anthropic 认识的形态：{type:'ephemeral', ttl?}（ttl 仅 1h 有效）
  if (cc.type && cc.type !== 'ephemeral') return undefined;
  const out = { type: 'ephemeral' };
  if (cc.ttl) out.ttl = cc.ttl;
  return out;
}

function contentPartToAnthropic(part) {
  if (typeof part === 'string') return { type: 'text', text: part };
  if (!part || typeof part !== 'object') return null;

  if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
    const out = { type: 'text', text: part.text || '' };
    const cc = pickCacheControl(part);
    if (cc) out.cache_control = cc;
    return out;
  }

  if (part.type === 'image_url' || part.type === 'input_image') {
    const image = part.image_url || part;
    const url = typeof image === 'string' ? image : image.url;
    if (!url) return null;
    const dataUrl = url.match(/^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/i);
    if (dataUrl) {
      return {
        type: 'image',
        source: { type: 'base64', media_type: dataUrl[1], data: dataUrl[2] },
      };
    }
    return { type: 'image', source: { type: 'url', url } };
  }

  // Accept already-Anthropic image parts as a convenience for mixed callers.
  if (part.type === 'image' && part.source) return { type: 'image', source: part.source };
  return null;
}

function contentToAnthropic(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  return content.map(contentPartToAnthropic).filter(Boolean);
}

function toolResultContent(content) {
  if (typeof content === 'string' || content == null) return content ?? '';
  if (Array.isArray(content)) {
    const parts = content.map(contentPartToAnthropic).filter(Boolean);
    return parts.length ? parts : '';
  }
  return textFromContent(content);
}

function appendAnthropicToolResult(messages, m) {
  const id = m.tool_call_id || m.call_id || m.id || deterministicCallId('call', m.name, messages.length);
  const block = {
    type: 'tool_result',
    tool_use_id: id,
    content: toolResultContent(m.content),
  };
  const last = messages[messages.length - 1];
  if (last && last.role === 'user' && last.content && last.content.every((part) => part.type === 'tool_result')) {
    last.content.push(block);
  } else {
    messages.push({ role: 'user', content: [block] });
  }
}

function appendAssistantToolUse(parts, m) {
  if (Array.isArray(m.tool_calls)) {
    m.tool_calls.forEach((call, index) => {
      const fn = call && (call.function || call);
      if (!fn || !fn.name) return;
      parts.push({
        type: 'tool_use',
        id: call.id || deterministicCallId('call', fn.name, index),
        name: fn.name,
        input: parseToolArguments(fn.arguments),
      });
    });
  }
  if (m.function_call && m.function_call.name) {
    parts.push({
      type: 'tool_use',
      id: m.function_call.id || deterministicCallId('call', m.function_call.name, 0),
      name: m.function_call.name,
      input: parseToolArguments(m.function_call.arguments),
    });
  }
}

// ---------- 请求：OpenAI → Anthropic ----------
function translateRequestToAnthropic(payload) {
  const system = [];
  const messages = [];
  for (const m of payload.messages || []) {
    if (!m) continue;
    if (m.role === 'system' || m.role === 'developer') {
      const text = textFromContent(m.content);
      if (text) system.push(text);
      continue;
    }
    if (m.role === 'tool' || m.role === 'function') {
      appendAnthropicToolResult(messages, m);
      continue;
    }
    if (m.role !== 'user' && m.role !== 'assistant') continue;

    const parts = contentToAnthropic(m.content);
    if (m.role === 'assistant') appendAssistantToolUse(parts, m);
    if (parts.length) {
      const msg = { role: m.role, content: parts };
      // 消息级 automatic caching：顶层 cache_control（Claude 新版自动缓存形式），同样要透传
      const msgCc = pickCacheControl(m);
      if (msgCc) msg.cache_control = msgCc;
      messages.push(msg);
    }
  }

  const out = {
    model: payload.model,
    max_tokens: payload.max_tokens || 8192,
    messages,
  };
  if (system.length) out.system = system.join('\n\n');

  const tools = [];
  for (const tool of payload.tools || []) {
    if (!tool || (tool.type && tool.type !== 'function')) continue;
    const fn = tool.function || tool;
    if (!fn.name) continue;
    tools.push({
      name: fn.name,
      ...(fn.description ? { description: fn.description } : {}),
      input_schema: fn.parameters || { type: 'object', properties: {} },
    });
  }
  // The legacy OpenAI `functions` field is still seen in a number of clients.
  for (const fn of payload.functions || []) {
    if (!fn || !fn.name) continue;
    tools.push({
      name: fn.name,
      ...(fn.description ? { description: fn.description } : {}),
      input_schema: fn.parameters || { type: 'object', properties: {} },
    });
  }

  const requestedChoice = payload.tool_choice !== undefined
    ? payload.tool_choice
    : payload.function_call;
  if (requestedChoice === 'none') {
    // Anthropic has historically represented "none" by omitting tools; auto/any/tool
    // are the native tool_choice variants.
    delete out.tools;
  } else if (tools.length) {
    out.tools = tools;
    let choice;
    if (requestedChoice === 'auto' || requestedChoice === undefined) choice = { type: 'auto' };
    else if (requestedChoice === 'required' || requestedChoice === 'any') choice = { type: 'any' };
    else if (typeof requestedChoice === 'object' && requestedChoice.name) {
      choice = { type: 'tool', name: requestedChoice.name };
    } else if (typeof requestedChoice === 'object' && requestedChoice.function
      && requestedChoice.function.name) {
      choice = { type: 'tool', name: requestedChoice.function.name };
    }
    if (choice && payload.parallel_tool_calls === false) choice.disable_parallel_tool_use = true;
    if (choice) out.tool_choice = choice;
  }

  if (payload.temperature != null) out.temperature = payload.temperature;
  if (payload.top_p != null) out.top_p = payload.top_p;
  if (payload.stop) out.stop_sequences = Array.isArray(payload.stop) ? payload.stop : [payload.stop];
  if (payload.stream) out.stream = true;
  return out;
}

// ---------- 非流式响应：Anthropic → OpenAI ----------
function translateResponseToOpenAI(anthropic, model) {
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  (anthropic.content || []).forEach((block, index) => {
    if (block.type === 'text') text += block.text || '';
    else if (block.type === 'thinking') reasoning += block.thinking || '';
    else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id || deterministicCallId('call', block.name, index),
        type: 'function',
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input || {}),
        },
      });
    }
  });
  const message = {
    role: 'assistant',
    content: text || null,
    ...(reasoning ? { reasoning_content: reasoning } : {}),
  };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: anthropic.id || `chatcmpl-anthropic-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor((anthropic.created_at ? Date.parse(anthropic.created_at) : Date.now()) / 1000),
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: STOP_REASON_MAP[anthropic.stop_reason] || 'stop',
    }],
    usage: {
      prompt_tokens: anthropic.usage?.input_tokens ?? 0,
      completion_tokens: anthropic.usage?.output_tokens ?? 0,
      total_tokens: (anthropic.usage?.input_tokens ?? 0) + (anthropic.usage?.output_tokens ?? 0),
    },
  };
}

// ---------- SSE 流：Anthropic 事件流 → OpenAI chunk 流 ----------
// Anthropic 事件：message_start → content_block_start/delta/stop → message_delta/stop。
function anthropicSSEToOpenAI(model) {
  let buf = '';
  const decoder = new StringDecoder('utf8');
  let id = `chatcmpl-anthropic-${Date.now()}`;
  let inputTokens = 0;
  let outputTokens = 0;
  let finish = null;
  let doneSent = false;
  const toolIndexes = new Map();
  let nextToolIndex = 0;

  const emit = (push, delta, finishReason) => {
    const chunk = {
      id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
    };
    push(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  const handleEvent = (push, ev) => {
    if (ev.type === 'message_start') {
      id = ev.message?.id || id;
      inputTokens = ev.message?.usage?.input_tokens ?? 0;
      outputTokens = ev.message?.usage?.output_tokens ?? outputTokens;
      emit(push, { role: 'assistant', content: '' });
      return;
    }

    if (ev.type === 'content_block_start') {
      const block = ev.content_block || {};
      if (block.type === 'text' && block.text) emit(push, { content: block.text });
      else if (block.type === 'thinking' && block.thinking) emit(push, { reasoning_content: block.thinking });
      else if (block.type === 'tool_use') {
        const index = toolIndexes.has(ev.index) ? toolIndexes.get(ev.index) : nextToolIndex++;
        toolIndexes.set(ev.index, index);
        const input = block.input && typeof block.input === 'object' ? block.input : null;
        emit(push, {
          tool_calls: [{
            index,
            id: block.id || deterministicCallId('call', block.name, index),
            type: 'function',
            function: { name: block.name, arguments: input ? JSON.stringify(input) : '' },
          }],
        });
      }
      return;
    }

    if (ev.type === 'content_block_delta') {
      const d = ev.delta || {};
      if (d.type === 'text_delta' && d.text) emit(push, { content: d.text });
      else if (d.type === 'thinking_delta' && d.thinking) emit(push, { reasoning_content: d.thinking });
      else if (d.type === 'input_json_delta') {
        const index = toolIndexes.has(ev.index) ? toolIndexes.get(ev.index) : 0;
        // Do not attempt to parse this partial value: it is valid for the stream to
        // end between JSON fragments, and clients need those exact bytes verbatim.
        if (typeof d.partial_json === 'string' && d.partial_json.length) {
          emit(push, { tool_calls: [{ index, function: { arguments: d.partial_json } }] });
        }
      }
      return;
    }

    if (ev.type === 'content_block_stop') return;

    if (ev.type === 'message_delta') {
      outputTokens = ev.usage?.output_tokens ?? outputTokens;
      if (ev.delta?.stop_reason) finish = STOP_REASON_MAP[ev.delta.stop_reason] || 'stop';
      return;
    }

    if (ev.type === 'message_stop') {
      if (doneSent) return;
      const tail = {
        id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
        choices: [{ index: 0, delta: {}, finish_reason: finish || (nextToolIndex ? 'tool_calls' : 'stop') }],
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
      };
      push(`data: ${JSON.stringify(tail)}\n\n`);
      push('data: [DONE]\n\n');
      doneSent = true;
    }
  };

  const processLine = (push, line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const dataStr = trimmed.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') return;
    try { handleEvent(push, JSON.parse(dataStr)); } catch (_) { /* 单事件解析失败不影响整体流 */ }
  };

  return new Transform({
    transform(chunk, _enc, cb) {
      buf += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        processLine(this.push.bind(this), line);
      }
      cb();
    },
    flush(cb) {
      buf += decoder.end();
      if (buf.trim()) processLine(this.push.bind(this), buf);
      if (!doneSent) this.push('data: [DONE]\n\n');
      cb();
    },
  });
}

// 错误响应也统一翻译成 OpenAI 风格（供 readErrorDetail 展示）
function translateErrorToOpenAI(anthropic, status) {
  return {
    error: {
      message: anthropic?.error?.message || `Anthropic HTTP ${status}`,
      type: anthropic?.error?.type || 'api_error',
      code: status,
    },
  };
}

module.exports = { translateRequestToAnthropic, translateResponseToOpenAI, anthropicSSEToOpenAI, translateErrorToOpenAI };
