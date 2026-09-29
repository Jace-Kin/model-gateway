'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  validateChatPayload,
  validateEmbeddingPayload,
  validateAnthropicPayload,
} = require('./lib/validation');

function expectBadRequest(fn, messagePattern) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, 'validator must throw');
  assert.equal(caught.statusCode, 400);
  assert.match(caught.message, messagePattern);
}

test('chat payload validation failures carry HTTP 400 semantics', () => {
  expectBadRequest(() => validateChatPayload(null), /JSON 对象/);
  expectBadRequest(() => validateChatPayload({ messages: [] }), /messages 必须是非空数组/);
  expectBadRequest(() => validateChatPayload({ messages: [{ role: 'user' }], max_tokens: 0 }), /max_tokens 必须是正整数/);
  expectBadRequest(() => validateChatPayload({ messages: [{ role: 'user' }], temperature: 2.1 }), /temperature/);
  expectBadRequest(() => validateChatPayload({ messages: [{ role: 'user' }], chain: ['ok', ''] }), /chain 项/);
});

test('embedding and Anthropic payload validation failures carry HTTP 400 semantics', () => {
  expectBadRequest(() => validateEmbeddingPayload({ input: 42 }), /input/);
  expectBadRequest(() => validateEmbeddingPayload({ input: [1] }), /input 数组/);
  expectBadRequest(
    () => validateAnthropicPayload({ model: 'claude-x', messages: [{ role: 'user' }] }),
    /max_tokens 必须是正整数/,
  );
});

test('valid payloads are returned without mutation', () => {
  const chat = { messages: [{ role: 'user', content: 'hello' }], stream: false };
  const embedding = { input: ['hello'] };
  const anthropic = { model: 'claude-x', messages: [{ role: 'user', content: 'hello' }], max_tokens: 32 };
  assert.equal(validateChatPayload(chat), chat);
  assert.equal(validateEmbeddingPayload(embedding), embedding);
  assert.equal(validateAnthropicPayload(anthropic), anthropic);
});

test('chat handler maps validator errors to a 400 OpenAI invalid_request_error envelope', () => {
  const source = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.match(
    source,
    /catch\s*\(e\)\s*\{\s*return json\(res,\s*400,\s*\{\s*error:\s*\{\s*message:\s*e\.message,\s*type:\s*['"]invalid_request_error['"]\s*\}\s*\}\);\s*\}/,
  );
});
