'use strict';
// Anthropic tool-use compatibility tests (offline, zero network).

const test = require('node:test');
const assert = require('node:assert');
const {
  translateRequestToAnthropic,
  translateResponseToOpenAI,
  anthropicSSEToOpenAI,
} = require('./lib/anthropic');

function sse(type, body) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
}

async function readSSE(transform, source, chunkSize) {
  const output = [];
  transform.on('data', (chunk) => output.push(chunk.toString()));
  await new Promise((resolve, reject) => {
    transform.on('end', resolve);
    transform.on('error', reject);
    for (let i = 0; i < source.length; i += chunkSize) {
      transform.write(source.slice(i, i + chunkSize));
    }
    transform.end();
  });
  return output.join('');
}

function parseOpenAIChunks(output) {
  return output
    .split('\n\n')
    .filter((part) => part.startsWith('data:') && part.trim() !== 'data: [DONE]')
    .map((part) => JSON.parse(part.slice(5).trim()));
}

test('request translates tools, tool_choice, tool_use/tool_result, and image content', () => {
  const out = translateRequestToAnthropic({
    model: 'claude-tools',
    messages: [
      { role: 'system', content: 'You may use tools.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at this.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
        ],
      },
      {
        role: 'assistant',
        content: 'I will check.',
        tool_calls: [{
          id: 'call_weather', type: 'function',
          function: { name: 'weather', arguments: '{"city":"Paris"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_weather', content: '{"temperature":21}' },
      {
        role: 'assistant',
        function_call: { name: 'lookup', arguments: '{"q":"x"}' },
      },
    ],
    tools: [{
      type: 'function',
      function: {
        name: 'weather',
        description: 'Get weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    }],
    tool_choice: { type: 'function', function: { name: 'weather' } },
    parallel_tool_calls: false,
  });

  assert.equal(out.system, 'You may use tools.');
  assert.deepEqual(out.messages[0].content[0], { type: 'text', text: 'Look at this.' });
  assert.deepEqual(out.messages[0].content[1], {
    type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' },
  });
  assert.equal(out.messages[1].content[1].type, 'tool_use');
  assert.equal(out.messages[1].content[1].id, 'call_weather');
  assert.deepEqual(out.messages[1].content[1].input, { city: 'Paris' });
  assert.equal(out.messages[2].role, 'user');
  assert.deepEqual(out.messages[2].content[0], {
    type: 'tool_result', tool_use_id: 'call_weather', content: '{"temperature":21}',
  });
  assert.equal(out.messages[3].content[0].type, 'tool_use');
  assert.equal(out.messages[3].content[0].name, 'lookup');
  assert.deepEqual(out.tools[0].input_schema, { type: 'object', properties: { city: { type: 'string' } } });
  assert.deepEqual(out.tool_choice, { type: 'tool', name: 'weather', disable_parallel_tool_use: true });
});

test('legacy functions, auto/any/none choices, and URL images are supported', () => {
  const out = translateRequestToAnthropic({
    functions: [{ name: 'search', parameters: { type: 'object' } }],
    function_call: 'auto',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.test/a.png' } }] }],
  });
  assert.equal(out.tools[0].name, 'search');
  assert.deepEqual(out.tool_choice, { type: 'auto' });
  assert.equal(out.messages[0].content[0].source.url, 'https://img.test/a.png');

  const required = translateRequestToAnthropic({
    tools: [{ type: 'function', function: { name: 'search' } }], tool_choice: 'required',
  });
  assert.deepEqual(required.tool_choice, { type: 'any' });
  const none = translateRequestToAnthropic({
    tools: [{ type: 'function', function: { name: 'search' } }], tool_choice: 'none',
  });
  assert.equal(none.tools, undefined);
  assert.equal(none.tool_choice, undefined);
});

test('response translates tool_use blocks, text, thinking, and tool_use stop reason', () => {
  const out = translateResponseToOpenAI({
    id: 'msg_tool',
    content: [
      { type: 'thinking', thinking: 'plan' },
      { type: 'text', text: 'checking' },
      { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 3, output_tokens: 5 },
  }, 'claude');
  assert.equal(out.choices[0].message.content, 'checking');
  assert.equal(out.choices[0].message.reasoning_content, 'plan');
  assert.deepEqual(out.choices[0].message.tool_calls, [{
    id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' },
  }]);
  assert.equal(out.choices[0].finish_reason, 'tool_calls');
  assert.equal(out.usage.total_tokens, 8);
});

test('SSE tool blocks support start, split input_json_delta, stop, and message finish', async () => {
  const source = [
    sse('message_start', { message: { id: 'msg_stream', usage: { input_tokens: 4 } } }),
    sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'call_s', name: 'weather' } }),
    sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":' } }),
    // Deliberately split the next event across transport chunks below.
    sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '"Paris"}' } }),
    sse('content_block_stop', { index: 0 }),
    sse('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } }),
    sse('message_stop', {}),
  ].join('');
  const output = await readSSE(anthropicSSEToOpenAI('claude'), source, 7);
  const chunks = parseOpenAIChunks(output);
  const toolDeltas = chunks.filter((c) => c.choices[0].delta.tool_calls);
  assert.equal(toolDeltas[0].choices[0].delta.tool_calls[0].id, 'call_s');
  assert.equal(toolDeltas[0].choices[0].delta.tool_calls[0].function.name, 'weather');
  assert.equal(toolDeltas.slice(1).map((c) => c.choices[0].delta.tool_calls[0].function.arguments).join(''), '{"city":"Paris"}');
  const last = chunks[chunks.length - 1];
  assert.equal(last.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(last.usage, { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 });
  assert.equal((output.match(/data: \[DONE\]/g) || []).length, 1);
});

test('SSE preserves text/thinking regressions and incomplete tool JSON', async () => {
  const source = [
    sse('message_start', { message: { usage: { input_tokens: 1 } } }),
    sse('content_block_start', { index: 0, content_block: { type: 'text', text: 'hello ' } }),
    sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'world' } }),
    sse('content_block_start', { index: 1, content_block: { type: 'thinking', thinking: 'think' } }),
    sse('content_block_delta', { index: 1, delta: { type: 'thinking_delta', thinking: 'ing' } }),
    sse('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'call_partial', name: 'lookup' } }),
    sse('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } }),
    sse('message_stop', {}),
  ].join('');
  const output = await readSSE(anthropicSSEToOpenAI('claude'), source, 11);
  const chunks = parseOpenAIChunks(output);
  assert.equal(chunks.map((c) => c.choices[0].delta.content).filter(Boolean).join(''), 'hello world');
  assert.equal(chunks.map((c) => c.choices[0].delta.reasoning_content).filter(Boolean).join(''), 'thinking');
  const partial = chunks.find((c) => c.choices[0].delta.tool_calls);
  assert.equal(partial.choices[0].delta.tool_calls[0].function.arguments, '');
  assert.equal(chunks.find((c) => c.choices[0].delta.tool_calls?.[0]?.function?.arguments === '{"q":').choices[0].delta.tool_calls[0].function.arguments, '{"q":');
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
});
