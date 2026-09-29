'use strict';

const MAX_MODEL_LENGTH = 512;
const MAX_CHAIN_ITEMS = 32;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fail(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function validateChatPayload(payload) {
  if (!isPlainObject(payload)) throw fail('请求体必须是 JSON 对象');
  if (payload.model != null && (typeof payload.model !== 'string' || !payload.model.trim() || payload.model.length > MAX_MODEL_LENGTH)) {
    throw fail('model 必须是非空字符串');
  }
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) throw fail('messages 必须是非空数组');
  for (const message of payload.messages) {
    if (!isPlainObject(message) || typeof message.role !== 'string') throw fail('messages 中每项必须包含字符串 role');
  }
  if (payload.stream != null && typeof payload.stream !== 'boolean') throw fail('stream 必须是 boolean');
  if (payload.max_tokens != null && (!Number.isInteger(payload.max_tokens) || payload.max_tokens <= 0)) throw fail('max_tokens 必须是正整数');
  if (payload.temperature != null && (!Number.isFinite(payload.temperature) || payload.temperature < 0 || payload.temperature > 2)) throw fail('temperature 必须在 0~2');
  if (payload.top_p != null && (!Number.isFinite(payload.top_p) || payload.top_p <= 0 || payload.top_p > 1)) throw fail('top_p 必须在 0~1');
  if (payload.chain != null) {
    if (!Array.isArray(payload.chain) || payload.chain.length > MAX_CHAIN_ITEMS) throw fail('chain 必须是最多 32 项的数组');
    if (payload.chain.some((item) => typeof item !== 'string' || !item.trim() || item.length > MAX_MODEL_LENGTH)) throw fail('chain 项必须是非空字符串');
  }
  return payload;
}

function validateEmbeddingPayload(payload) {
  if (!isPlainObject(payload)) throw fail('请求体必须是 JSON 对象');
  if (payload.model != null && (typeof payload.model !== 'string' || !payload.model.trim() || payload.model.length > MAX_MODEL_LENGTH)) throw fail('model 必须是非空字符串');
  if (typeof payload.input !== 'string' && !Array.isArray(payload.input)) throw fail('input 必须是字符串或数组');
  if (Array.isArray(payload.input) && payload.input.some((item) => typeof item !== 'string' && !Array.isArray(item))) throw fail('input 数组只能包含字符串或 token 数组');
  if (payload.input.length > 2048) throw fail('input 项数过多');
  return payload;
}

function validateAnthropicPayload(payload) {
  if (!isPlainObject(payload)) throw fail('请求体必须是 JSON 对象');
  if (typeof payload.model !== 'string' || !payload.model.trim()) throw fail('model 必须是非空字符串');
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) throw fail('messages 必须是非空数组');
  if (!Number.isInteger(payload.max_tokens) || payload.max_tokens <= 0) throw fail('max_tokens 必须是正整数');
  if (payload.stream != null && typeof payload.stream !== 'boolean') throw fail('stream 必须是 boolean');
  for (const message of payload.messages) {
    if (!isPlainObject(message) || typeof message.role !== 'string') throw fail('messages 中每项必须包含字符串 role');
  }
  return payload;
}

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

module.exports = { validateChatPayload, validateEmbeddingPayload, validateAnthropicPayload, errorMessage };
