'use strict';
const assert = require('node:assert/strict');
const { FEEDS, createLaunchFeed } = require('./lib/model-launches');
const now = Date.parse('2026-09-17T12:00:00Z');
const text = [
  '<Update label="2026-09-16" description="  GLM-5.9">',
  '参见 [/guides/lm/glm-5-9](/guides/lm/glm-5-9)。</Update>',
  '<Update label="2026-09-10" description="GLM-5.9 预览版上线">',
  '模型 [GLM-5.9](/glm-5-9) 上线。</Update>',
  '<Update label="2026-8-19" description="GLM-5.3-Flash 原生多模态模型上线">',
  '详见 [GLM-5.3-Flash](/glm-5-3-flash)。</Update>',
  '<Update label="2026-09-12" description="GLM Coding Plan 团队版上线">',
  '套餐见 [pricing](/pricing)。</Update>',
  '<Update label="2026-09-20" description="未来条目"><a href="/x/glm-99">glm-99</a></Update>',
].join('\n');
for (const m of text.matchAll(/<Update\s+label="(\d{4})-(\d{1,2})-(\d{1,2})"([^>]*)>([\s\S]*?)<\/Update>/g)) {
  console.log(JSON.stringify({ date: m.slice(1, 4).join('-'), description: /description="([^"]*)"/.exec(m[4])?.[1], body: m[5] }));
}
const parsed = FEEDS.zai.parseText(text, now);
console.log('parsed', JSON.stringify(parsed));
assert.deepEqual(parsed, [
  { model: 'glm-5.9', ts: Date.parse('2026-09-10T00:00:00Z'), datePrecision: 'day' },
  { model: 'glm-5.3-flash', ts: Date.parse('2026-08-19T00:00:00Z'), datePrecision: 'day' },
]);
(async () => {
  const result = await createLaunchFeed({ now: () => now, fetchJSON: async () => text }).get([{ name: 'zai' }]);
  console.log('cutoff', new Date(now - 7 * 86400000).toISOString(), 'newModels', JSON.stringify(result.newModels));
  assert.equal(result.launchProviders[0].status, 'ok');
  assert.deepEqual(result.newModels, []);
  console.log('PASS: description wins, earliest announcement wins, exact 168-hour cutoff excludes September 10 midnight.');
})().catch(error => { console.error(error); process.exitCode = 1; });
