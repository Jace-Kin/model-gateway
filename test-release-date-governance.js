'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  makeReleaseMeta,
  normalizeReleaseMetadata,
  releaseMetaFromFeed,
} = require('./lib/release-date');

test('release metadata accepts only trusted statuses and isolates legacy dates', () => {
  const trusted = makeReleaseMeta({ date: '2026-09-11', basis: 'user_specified', status: 'user-specified' });
  assert.equal(trusted.releasedAtStatus, 'user-specified');
  const model = { releasedAt: '2026-08-01' };
  normalizeReleaseMetadata(model);
  assert.equal(model.releasedAt, undefined);
  assert.equal(model.releasedAtStatus, 'unknown');
  assert.equal(model.releasedAtSource, 'legacy-unverified');
  assert.equal(model.unverifiedReleasedAt, '2026-08-01');
});

test('feed metadata is converted into a sortable trusted date', () => {
  const meta = releaseMetaFromFeed({
    launchedAt: '2026-09-11T00:00:00.000Z',
    dateBasis: 'supplier_publish_time',
    dateStatus: 'verified',
    sourceURL: 'https://example.test/model',
    datePrecision: 'day',
  });
  assert.deepEqual(meta, {
    releasedAt: '2026-09-11',
    releasedAtStatus: 'verified',
    releasedAtSource: 'supplier_publish_time',
    releasedAtURL: 'https://example.test/model',
    datePrecision: 'day',
    dateNote: null,
  });
});

test('catalog exposes source/status and sorts trusted dates globally', () => {
  const { buildCatalog } = require('./lib/server/catalog');
  const cfg = { providers: [
    { name: 'newer', enabled: true, models: [{ id: 'b', releasedAt: '2026-01-01', releasedAtStatus: 'unknown' }] },
    { name: 'older', enabled: true, models: [{ id: 'a', releasedAt: '2026-09-01', releasedAtStatus: 'unknown' }] },
  ] };
  const feed = { newModels: [
    { provider: 'newer', model: 'b', launchedAt: '2026-09-10T00:00:00Z', ts: Date.parse('2026-09-10'), dateBasis: 'supplier_publish_time', dateStatus: 'verified', sourceURL: 'https://example.test/b' },
  ] };
  const out = buildCatalog(cfg, feed, { modelTierSmart: () => ({ tier: 'std', source: 'unknown', rank: null }), isFreeModel: () => false });
  assert.equal(out.items[0].qualified, 'newer/b');
  assert.equal(out.items[0].releasedAtStatus, 'verified');
  assert.equal(out.items[1].releasedAt, null);
  assert.equal(out.items[1].releasedAtStatus, 'unknown');
  assert.equal(out.dateAudit.verified, 1);
  assert.equal(out.dateAudit.unknown, 1);
});

test('price sync never fills a provider date from OpenRouter or LiteLLM', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'lib/pricesync.js'), 'utf8');
  const start = source.indexOf('async function syncPrices');
  const end = source.indexOf('module.exports', start);
  const body = source.slice(start, end);
  const model = { id: 'zai/glm-5.3' };
  const context = {
    OPENROUTER_URL: 'https://openrouter.test/models',
    LITELLM_URL: 'https://litellm.test/models',
    fetchJson: async () => ({}),
    fetchOpenrouter: async () => ({ data: [{ id: model.id, created: 1700000000, pricing: { prompt: '0.000001', completion: '0.000002' } }] }),
    fetchLitellm: async () => ({ 'glm-5.3': { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002, release_date: '2026-09-01' } }),
    syncProviderDocs: async () => ({ ok: true }),
    makePriceEvidence: () => ({ source: 'test', fetchedAt: Date.now(), ttlMs: 1000 }),
    refreshEvidenceState: (evidence) => evidence,
    markEvidenceAttempt: (evidence) => evidence,
    DEFAULT_PRICE_TTL_MS: 1000,
    isOpenRouter: (provider) => provider.name === 'openrouter',
    buildPriceIndexes: require('./lib/pricesync').buildPriceIndexes,
    lookupIndex: require('./lib/pricesync').lookupIndex,
    setMetadata: require('./lib/pricesync').setMetadata,
    markProviderSourceFailure: () => {},
    NO_TOKEN_PRICE: new Set(),
    modelRef: model,
  };
  vm.createContext(context);
  vm.runInContext(body, context);
  const result = await vm.runInContext(`syncPrices({providers:[{name:'zai',enabled:true,docs:{type:'markdown'},models:[modelRef]}]}, null, () => {})`, context);
  assert.equal(result.ok, true);
  assert.equal(model.releasedAt, undefined);
  assert.equal(model.releasedAtStatus, undefined);
});
