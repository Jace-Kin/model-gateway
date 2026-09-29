'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FEEDS, createLaunchFeed } = require('./lib/model-launches');
const now = Date.parse('2026-09-17T12:00:00Z');
const block = (date, title, body) => `<div class="flex gap-4"><div><div class="border">${date}</div></div><div><h3>${title}</h3>${body}</div></div>`;
const page = content => `<article><div class="prose">${content}</div></article>`;

test('SiliconFlow uses public release notes without configured credentials', async () => {
  const calls = [];
  const feed = createLaunchFeed({ now: () => now, fetchJSON: async (url, options) => {
    calls.push({ url, options });
    return page(block('2026.09.09', '【模型服务调整】模型将下线', '<p>2026-09-11 <code>vendor/old-model</code></p>'));
  } });
  const result = await feed.get([{ name: 'siliconflow', apiKey: 'must-not-leave-configured-host', baseURL: 'https://api.siliconflow.cn/v1' }]);
  assert.equal(calls[0].url, 'https://docs.siliconflow.cn/docs/release-notes/overview');
  assert.deepEqual(calls[0].options.headers, {});
  assert.equal(calls[0].options.raw, true);
  assert.equal(result.launchProviders[0].status, 'ok');
  assert.equal(result.launchProviders[0].count, 0);
  assert.deepEqual(result.newModels, []);
});

test('SiliconFlow accepts explicit new-model blocks, not adjustment dates or future entries', () => {
  const html = page(
    block('2026.09.16', '【新模型上线】New', '<code>vendor/New-1</code>') +
    block('2026.09.15', '【模型价格调整】Price', '<code>vendor/Old-1</code>') +
    block('2026.09.14', '【新模型上线】New', '<code>vendor/New-1</code><code>vendor/New-2</code>') +
    block('2026.09.13', '【模型服务调整】下线', '<code>vendor/Old-2</code>') +
    block('2026.09.20', '【新模型上线】Future', '<code>vendor/Future-1</code>') +
    block('2026.02.30', '【新模型上线】Invalid', '<code>vendor/Invalid-1</code>'));
  assert.deepEqual(FEEDS.siliconflow.parseText(html, now), [
    { model: 'vendor/New-1', ts: Date.parse('2026-09-14T00:00:00Z'), datePrecision: 'day' },
    { model: 'vendor/New-2', ts: Date.parse('2026-09-14T00:00:00Z'), datePrecision: 'day' },
  ]);
});

test('SiliconFlow structure drift is an error, not an empty success', async () => {
  const feed = createLaunchFeed({ now: () => now, fetchJSON: async () => '<html>Sign in</html>' });
  const result = await feed.get([{ name: 'siliconflow' }]);
  assert.equal(result.launchProviders[0].status, 'error');
  assert.equal(result.launchProviders[0].error, '公告结构无法识别');
});
