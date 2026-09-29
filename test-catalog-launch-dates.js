'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildCatalog } = require('./lib/server/catalog');

test('catalog uses historical supplier dates, corrects conflicts and never substitutes another provider', () => {
  const cfg = {
    providers: [
      { name: 'agnes', enabled: true, models: [{ id: 'agnes-2.5-pro' }, { id: 'agnes-3.0-flash', releasedAt: '2026-08-01' }, { id: 'agnes-image-2.1-flash' }] },
      { name: 'other', enabled: true, models: [{ id: 'agnes-2.5-pro' }] },
    ],
  };
  const before = JSON.stringify(cfg);
  const feed = {
    newModels: [
      { provider: 'agnes', model: 'agnes-2.5-pro', launchedAt: '2026-08-01T00:00:00Z', ts: Date.parse('2026-08-01'), sourceURL: 'https://wiki.agnes-ai.com/en/docs/agnes-25-pro.md' },
      { provider: 'agnes', model: 'agnes-3.0-flash', launchedAt: '2026-09-11T00:00:00Z', ts: Date.parse('2026-09-11'), sourceURL: 'https://wiki.agnes-ai.com/en/docs/agnes-30-flash.md' },
    ],
  };
  const out = buildCatalog(cfg, feed, { isFreeModel: () => false, modelTierSmart: () => ({ tier: 'std', source: 'unknown', rank: null }) });
  const find = (p, id) => out.items.find((m) => m.provider === p && m.id === id);
  assert.equal(find('agnes', 'agnes-2.5-pro').releasedAt, '2026-08-01');
  assert.equal(find('agnes', 'agnes-3.0-flash').releasedAt, '2026-09-11');
  assert.equal(find('agnes', 'agnes-image-2.1-flash').releasedAt, null);
  // 同名模型在别的渠道不得被借用日期
  assert.equal(find('other', 'agnes-2.5-pro').releasedAt, null);
  assert.equal(find('agnes', 'agnes-2.5-pro').launchVerified, true);
  // 投影不得修改输入配置
  assert.equal(JSON.stringify(cfg), before);
});
