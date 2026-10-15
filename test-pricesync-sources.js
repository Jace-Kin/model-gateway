'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { syncPrices, buildPriceIndexes } = require('./lib/pricesync');
const {
  applyPrices,
  canWritePriceFromDocs,
  isPriceEvidenceStale,
  makePriceEvidence,
} = require('./lib/docsprice');
const { migrateConfig, parseArgs } = require('./scripts/migrate-config-v2');
const { makeReleaseMeta } = require('./lib/release-date');

function cloned(value) {
  return JSON.parse(JSON.stringify(value));
}

test('OpenRouter formal prices are restricted to the openrouter channel', async () => {
  const cfg = {
    providers: [
      { name: 'openrouter', models: [{ id: 'vendor/model', priceIn: null, priceOut: null, priceSource: 'no-public-price' }] },
      { name: 'other', models: [{ id: 'vendor/model', priceIn: null, priceOut: null, priceSource: 'auto' }] },
    ],
  };
  const openrouter = {
    data: [{ id: 'vendor/model', context_length: 200000, max_completion_tokens: 8000, pricing: { prompt: '0.000001', completion: '0.000002' } }],
  };
  const litellm = {
    'vendor/model': { input_cost_per_token: 99, output_cost_per_token: 99, max_input_tokens: 111, max_output_tokens: 222 },
  };
  const result = await syncPrices(cfg, null, null, {
    now: '2026-09-25T00:00:00.000Z',
    fetchOpenrouter: async () => openrouter,
    fetchLitellm: async () => litellm,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(
    [cfg.providers[0].models[0].priceIn, cfg.providers[0].models[0].priceOut],
    [1, 2],
  );
  assert.equal(cfg.providers[0].models[0].priceEvidence.source, 'openrouter');
  assert.deepEqual(
    [cfg.providers[1].models[0].priceIn, cfg.providers[1].models[0].priceOut],
    [null, null],
  );
  assert.equal(cfg.providers[1].models[0].context, 111);
  assert.equal(cfg.providers[1].models[0].output, 222);
  assert.equal(cfg.providers[1].models[0].metadataEvidence.source, 'litellm');
  assert.equal('priceIn' in cfg.providers[1].models[0].metadataEvidence, false);
});

test('OpenRouter negative routing sentinel is ignored instead of becoming a formal price', async () => {
  const cfg = {
    providers: [{
      name: 'openrouter',
      models: [
        { id: 'openrouter/auto', priceIn: null, priceOut: null, priceSource: 'no-public-price' },
        { id: 'openrouter/fusion', priceIn: 3, priceOut: 9, priceSource: 'auto' },
      ],
    }],
  };
  const result = await syncPrices(cfg, null, null, {
    now: '2026-09-25T00:00:00.000Z',
    fetchOpenrouter: async () => ({
      data: [
        { id: 'openrouter/auto', context_length: 2000000, pricing: { prompt: '-1', completion: '-1' } },
        { id: 'openrouter/fusion', context_length: 1000000, pricing: { prompt: '-1', completion: '-1' } },
      ],
    }),
    fetchLitellm: async () => ({}),
  });
  assert.equal(result.ok, true);
  assert.deepEqual([cfg.providers[0].models[0].priceIn, cfg.providers[0].models[0].priceOut], [null, null]);
  assert.equal(cfg.providers[0].models[0].priceSource, 'no-public-price');
  assert.equal(cfg.providers[0].models[0].context, 2000000);
  assert.deepEqual([cfg.providers[0].models[1].priceIn, cfg.providers[0].models[1].priceOut], [3, 9]);
  assert.equal(cfg.providers[0].models[1].context, 1000000);

  const indexes = buildPriceIndexes({
    data: [
      { id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } },
      { id: 'openrouter/chat', pricing: { prompt: '0.000001', completion: '0.000002' } },
    ],
  }, {});
  assert.deepEqual(indexes.openrouter.get('auto'), { priceIn: null, priceOut: null, context: null, output: null });
  assert.deepEqual(indexes.openrouter.get('chat'), { priceIn: 1, priceOut: 2, context: null, output: null });
});

test('docs adapters preserve last-known-good when an upstream price field is negative', () => {
  const models = [{ id: 'openrouter/auto', priceIn: 3, priceOut: 9, priceSource: 'doc' }];
  const r = { priceEvidence: makePriceEvidence({ source: 'modelsapi', sourceUrl: 'https://openrouter.ai/api/v1', fetchedAt: '2026-09-25T00:00:00.000Z' }) };
  applyPrices(models, r, () => ({
    std: { priceIn: -1, priceOut: -1 },
    releaseMeta: makeReleaseMeta({ date: '2026-09-25', basis: 'supplier_directory_created' }),
  }), r.priceEvidence);
  assert.deepEqual([models[0].priceIn, models[0].priceOut, models[0].priceSource], [3, 9, 'doc']);
  assert.equal(r.invalidPrices, 2);
  assert.equal(models[0].priceEvidence.lastAttemptStatus, 'no-match');
  assert.equal(models[0].releasedAt, '2026-09-25');
});

test('applyPrices covers free, promo, discount, std and none result branches', () => {
  const evidence = () => makePriceEvidence({ source: 'doc', sourceUrl: 'https://docs.example', fetchedAt: '2026-09-25T00:00:00.000Z' });
  const baseR = () => ({ priceEvidence: evidence(), free: 0, discount: 0, priced: 0, invalidPrices: 0, dated: 0 });

  // free：写 0/0 + promoFree + priceSource=promo
  const freeModel = [{ id: 'm', priceIn: null, priceOut: null, priceSource: 'no-public-price' }];
  const freeR = baseR();
  applyPrices(freeModel, freeR, () => ({ free: true, text: '限时免费' }), freeR.priceEvidence);
  assert.equal(freeModel[0].priceIn, 0);
  assert.equal(freeModel[0].priceOut, 0);
  assert.equal(freeModel[0].priceSource, 'promo');
  assert.equal(freeModel[0].promoFree, true);
  assert.equal(freeR.free, 1);

  // promoPrice 带 discount：折后价直写 + 记录折扣
  const promoModel = [{ id: 'm' }];
  const promoR = baseR();
  applyPrices(promoModel, promoR, () => ({ promoPrice: { priceIn: 0.25, priceOut: 1 }, discount: 50, text: '限时折扣' }), promoR.priceEvidence);
  assert.equal(promoModel[0].priceIn, 0.25);
  assert.equal(promoModel[0].priceSource, 'promo');
  assert.equal(promoModel[0].promoDiscount, 50);
  assert.equal(promoR.discount, 1);

  // discount + std：折扣价 = std 原价 × pct%
  const discountModel = [{ id: 'm', priceIn: 1, priceOut: 3, priceSource: 'doc' }];
  const discountR = baseR();
  applyPrices(discountModel, discountR, () => ({ discount: 50, std: { priceIn: 1, priceOut: 3 }, text: '限时折扣' }), discountR.priceEvidence);
  assert.equal(discountModel[0].priceIn, 0.5);
  assert.equal(discountModel[0].priceOut, 1.5);
  assert.equal(discountModel[0].priceSource, 'promo');
  assert.equal(discountR.discount, 1);

  // std：价格变化才递增 priced 计数
  const stdModel = [{ id: 'm', priceIn: 1, priceOut: 3, priceSource: 'doc' }];
  const stdR = baseR();
  applyPrices(stdModel, stdR, () => ({ std: { priceIn: 2, priceOut: 4 } }), stdR.priceEvidence);
  assert.equal(stdModel[0].priceIn, 2);
  assert.equal(stdModel[0].priceOut, 4);
  assert.equal(stdR.priced, 1);
  // 值未变 → 不递增
  const sameR = baseR();
  applyPrices(stdModel, sameR, () => ({ std: { priceIn: 2, priceOut: 4 } }), sameR.priceEvidence);
  assert.equal(sameR.priced, 0);

  // none：保留 last-known-good
  const noneModel = [{ id: 'm', priceIn: 1, priceOut: 3, priceSource: 'doc', promoText: '保留' }];
  const noneR = baseR();
  applyPrices(noneModel, noneR, () => ({ none: true }), noneR.priceEvidence);
  assert.equal(noneModel[0].priceIn, 1);
  assert.equal(noneModel[0].priceSource, 'doc');
  assert.equal(noneModel[0].promoText, '保留');
  assert.equal(noneR.priced, 0);
});

test('cross-channel docs.from is metadata-only and cannot write borrowed price or free status', async () => {
  const cfg = {
    providers: [{
      name: 'dots',
      docs: { type: 'modelsapi', from: 'zenmux' },
      models: [{ id: 'dots3-note-prev', priceIn: null, priceOut: null, priceSource: 'no-public-price' }],
    }],
  };
  const result = await syncPrices(cfg, null, () => {}, {
    fetchOpenrouter: async () => ({ data: [] }),
    fetchLitellm: async () => ({ 'dots3-note-prev': { input_cost_per_token: 1, output_cost_per_token: 2 } }),
  });
  assert.equal(result.ok, true);
  assert.deepEqual([cfg.providers[0].models[0].priceIn, cfg.providers[0].models[0].priceOut], [null, null]);
  assert.equal(cfg.providers[0].models[0].promoFree, undefined);
  assert.equal(canWritePriceFromDocs({ name: 'dots' }, { from: 'zenmux' }), false);
  assert.equal(canWritePriceFromDocs({ name: 'zenmux' }, { from: 'self' }), true);
});

test('failed source refresh preserves last-known-good and marks evidence stale/failed', async () => {
  const old = makePriceEvidence({ source: 'openrouter', sourceUrl: 'https://openrouter.ai/api/v1/models', fetchedAt: '2026-09-20T00:00:00.000Z' });
  const cfg = {
    providers: [{ name: 'openrouter', models: [{ id: 'vendor/model', priceIn: 1.25, priceOut: 5, priceSource: 'auto', priceEvidence: old }] }],
  };
  const before = cloned(cfg.providers[0].models[0]);
  const result = await syncPrices(cfg, null, null, {
    now: '2026-09-25T00:00:00.000Z',
    fetchOpenrouter: async () => { throw new Error('offline'); },
    fetchLitellm: async () => { throw new Error('offline'); },
  });
  assert.equal(result.ok, false);
  assert.deepEqual([cfg.providers[0].models[0].priceIn, cfg.providers[0].models[0].priceOut], [1.25, 5]);
  assert.equal(cfg.providers[0].models[0].priceEvidence.stale, true);
  assert.equal(cfg.providers[0].models[0].priceEvidence.lastAttemptStatus, 'failed');
  assert.deepEqual({ priceIn: before.priceIn, priceOut: before.priceOut, priceSource: before.priceSource }, { priceIn: 1.25, priceOut: 5, priceSource: 'auto' });
});

test('a successful but incomplete docs parse does not erase promo last-known-good', () => {
  const models = [{ id: 'model', priceIn: 0, priceOut: 0, priceSource: 'promo', promoFree: true, promoText: 'official free' }];
  const r = { priceEvidence: makePriceEvidence({ source: 'doc', sourceUrl: 'https://docs.example', fetchedAt: '2026-09-25T00:00:00.000Z' }) };
  applyPrices(models, r, () => ({ none: true }), r.priceEvidence);
  assert.equal(models[0].priceIn, 0);
  assert.equal(models[0].promoFree, true);
  assert.equal(models[0].promoText, 'official free');
  assert.equal(models[0].priceEvidence.lastAttemptStatus, 'no-match');
  assert.equal(models[0].priceEvidence.source, 'doc');
});

test('price evidence carries source, channel, fetch time, TTL and stale state', () => {
  const evidence = makePriceEvidence({
    source: 'openrouter', sourceUrl: 'https://openrouter.ai/api/v1/models', sourceChannel: 'openrouter', fetchedAt: '2026-09-25T00:00:00.000Z', ttlMs: 1000,
  });
  assert.equal(evidence.source, 'openrouter');
  assert.equal(evidence.sourceChannel, 'openrouter');
  assert.equal(evidence.fetchedAt, '2026-09-25T00:00:00.000Z');
  assert.equal(evidence.expiresAt, '2026-09-25T00:00:01.000Z');
  assert.equal(isPriceEvidenceStale(evidence, Date.parse('2026-09-25T00:00:01.000Z')), true);
});

test('config v2 migration isolates dots, resolves B.A.I empty auto, and isolates ModelScope legacy dates', () => {
  const input = {
    providers: [
      {
        name: 'dots',
        docs: { type: 'modelsapi', from: 'zenmux' },
        models: [{ id: 'dots3-note-prev', priceIn: 0, priceOut: 0, priceSource: 'promo', promoFree: true, promoText: 'zenmux free' }],
      },
      {
        name: 'bai',
        models: [
          { id: 'empty-auto', priceIn: null, priceOut: null, priceSource: 'auto' },
          { id: 'official', priceIn: 1, priceOut: 2, priceSource: 'doc' },
        ],
      },
      {
        name: 'modelscope',
        models: [
          { id: 'borrowed', priceIn: 0.15, priceOut: 0.6, priceSource: 'auto', releasedAt: '2026-09-10' },
          { id: 'unsourced', releasedAt: '2026-09-11' },
          { id: 'magicube', priceIn: 0, priceOut: 0, priceSource: 'ms-free-tier' },
        ],
      },
    ],
  };
  const { config, report } = migrateConfig(input, { now: '2026-09-25T00:00:00.000Z' });
  assert.equal(config.schemaVersion, 2);
  const dots = config.providers[0];
  assert.equal('from' in dots.docs, false);
  assert.deepEqual([dots.models[0].priceIn, dots.models[0].priceOut, dots.models[0].priceSource], [null, null, 'no-public-price']);
  assert.equal(dots.models[0].promoFree, undefined);
  const bai = config.providers[1].models;
  assert.equal(bai[0].priceSource, undefined);
  assert.equal(bai[0].priceStatus, 'unresolved');
  assert.deepEqual([bai[1].priceIn, bai[1].priceOut, bai[1].priceSource], [1, 2, 'doc']);
  const ms = config.providers[2];
  assert.equal(ms.billingMode, 'modelscope-magicube');
  assert.deepEqual([ms.models[0].priceIn, ms.models[0].priceOut, ms.models[0].priceSource], [null, null, 'no-public-price']);
  assert.deepEqual([ms.models[1].priceIn, ms.models[1].priceOut, ms.models[1].priceSource], [null, null, 'no-public-price']);
  assert.equal(ms.models[0].releasedAt, '2026-09-10');
  assert.equal(ms.models[0].releaseDate, undefined);
  assert.equal(ms.models[2].priceSource, 'ms-free-tier');
  assert.equal(ms.models[2].priceStatus, 'modelscope-magicube');
  assert.equal(report.models.length, 6);
  assert.ok(report.models.every((row) => row.before && row.after && row.action && row.reason));
  assert.deepEqual(input.providers[0].models[0].priceSource, 'promo');
});

test('migration CLI accepts only check/apply plus expected SHA and requires SHA for apply', () => {
  const digest = 'a'.repeat(64);
  assert.deepEqual(parseArgs(['--check']), { mode: 'check', expectedSha256: null });
  assert.deepEqual(parseArgs(['--check', '--expected-sha256', digest]), { mode: 'check', expectedSha256: digest });
  assert.deepEqual(parseArgs(['--apply', '--expected-sha256', digest]), { mode: 'apply', expectedSha256: digest });
  assert.throws(() => parseArgs(['--apply']), /requires --expected-sha256/);
  assert.throws(() => parseArgs(['--check', '--apply', '--expected-sha256', digest]), /unsupported argument combination/);
  assert.throws(() => parseArgs(['--config', 'other.json']), /unsupported argument/);
});
