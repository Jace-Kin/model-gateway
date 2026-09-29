'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createConfigStore,
  createSecureGatewayDefaults,
  isWeakCredential,
  generateApiKey,
  generateAdminToken,
  validateConfig,
  splitDerived,
  mergeDerived,
  derivedSidecarPath,
  CONFIG_SCHEMA_VERSION,
} = require('./lib/config');
const { createQuotaStore } = require('./lib/quota');

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function validConfig() {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    gateway: createSecureGatewayDefaults(),
    providers: [{
      name: 'test-provider',
      baseURL: 'https://example.test/v1',
      apiKey: 'provider-test-key-123456789',
      keys: ['provider-test-key-123456789'],
      enabled: true,
      weight: 1,
      models: [{ id: 'test/model', type: 'chat' }],
    }],
    chains: { fast: ['test-provider/test/model'] },
    tokens: [{ id: 'tk-test', key: 'sk-gw-test-1234567890', name: 'test', enabled: true }],
    aliases: {},
    routeGroups: [{ id: 'rg-test', name: 'test group', models: ['test-provider/test/model'], active: true }],
  };
}

test('schema v2 uses loopback host and generated high-entropy defaults', () => {
  const first = createSecureGatewayDefaults();
  const second = createSecureGatewayDefaults();
  assert.equal(first.host, '127.0.0.1');
  assert.equal(first.allowRemoteAdmin, false);
  assert.notEqual(first.apiKey, first.adminToken);
  assert.notEqual(first.apiKey, second.apiKey);
  assert.ok(generateApiKey().startsWith('sk-gateway-'));
  assert.ok(generateAdminToken().length >= 40);
  assert.equal(isWeakCredential('sk-gateway-local-2026'), true);
  assert.equal(isWeakCredential('admin'), true);
  assert.equal(isWeakCredential(first.apiKey), false);
  assert.equal(validateConfig(validConfig()).valid, true);
});

test('strict validation rejects malformed provider, token, model and route group', () => {
  const invalid = validConfig();
  invalid.providers[0].baseURL = 'file:///etc/passwd';
  invalid.providers[0].models[0].id = '';
  invalid.tokens[0].quotaLimit = -1;
  invalid.routeGroups[0].models = [42];
  assert.throws(() => validateConfig(invalid), /配置校验失败/);
});

test('derived evidence splits to a sidecar and round-trips through the store', (t) => {
  const filePath = path.join(tempDir(t), 'config.json');
  const store = createConfigStore(filePath);
  const cfg = validConfig();
  cfg.providers[0].models[0].priceEvidence = { source: 'openrouter', fetchedAt: '2026-09-25T00:00:00.000Z', stale: false };
  cfg.providers[0].models[0].metadataEvidence = { source: 'litellm', fetchedAt: '2026-09-25T00:00:00.000Z' };
  store.save(cfg);

  const sidecarPath = derivedSidecarPath(filePath);
  const core = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
  // 核心配置不再携带派生记账，sidecar 单独保存
  assert.equal('priceEvidence' in core.providers[0].models[0], false);
  assert.equal('metadataEvidence' in core.providers[0].models[0], false);
  assert.equal(sidecar.models['test-provider/test/model'].priceEvidence.source, 'openrouter');
  assert.equal(sidecar.schemaVersion, 1);

  // 重新加载时合并回完整模型
  const reloaded = createConfigStore(filePath).load();
  assert.equal(reloaded.providers[0].models[0].priceEvidence.source, 'openrouter');
  assert.equal(reloaded.providers[0].models[0].metadataEvidence.source, 'litellm');
});

test('missing or corrupt sidecar degrades to no derived bookkeeping without breaking load', (t) => {
  const filePath = path.join(tempDir(t), 'config.json');
  const sidecarPath = derivedSidecarPath(filePath);
  const store = createConfigStore(filePath);
  store.save(validConfig());

  // sidecar 缺失
  fs.rmSync(sidecarPath);
  const withoutSidecar = createConfigStore(filePath).load();
  assert.equal(withoutSidecar.providers[0].models[0].id, 'test/model');
  assert.equal('priceEvidence' in withoutSidecar.providers[0].models[0], false);

  // sidecar 损坏
  fs.writeFileSync(sidecarPath, '{ not json');
  const withBrokenSidecar = createConfigStore(filePath).load();
  assert.equal(withBrokenSidecar.providers[0].models[0].id, 'test/model');
});

test('split and merge are inverse for arbitrary derived payloads', () => {
  const cfg = validConfig();
  cfg.providers[0].models[0].priceEvidence = { source: 'x', nested: { a: 1 } };
  const { core, derived } = splitDerived(cfg);
  const back = mergeDerived(core, derived);
  assert.deepEqual(back.providers[0].models[0].priceEvidence, { source: 'x', nested: { a: 1 } });
  // 输入对象不被 splitDerived 修改
  assert.deepEqual(cfg.providers[0].models[0].priceEvidence, { source: 'x', nested: { a: 1 } });
});

test('config store writes atomically and preserves externally edited untouched sections', (t) => {
  const filePath = path.join(tempDir(t), 'config.json');
  const store = createConfigStore(filePath);
  const config = validConfig();
  store.save(config);

  const loaded = store.load();
  const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  disk.aliases = { external: 'test-provider/test/model' };
  fs.writeFileSync(filePath, JSON.stringify(disk, null, 2));
  loaded.providers[0].weight = 7;

  store.save(loaded);
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(saved.schemaVersion, 2);
  assert.equal(saved.providers[0].weight, 7);
  assert.deepEqual(saved.aliases, { external: 'test-provider/test/model' });
  assert.equal(fs.readdirSync(path.dirname(filePath)).some((name) => name.endsWith('.tmp')), false);
});

test('quota snapshot includes all auxiliary sections and resetTokenUsage persists synchronously', (t) => {
  const filePath = path.join(tempDir(t), 'state.json');
  const fixedNow = Date.parse('2026-09-25T08:00:00Z');
  const store = createQuotaStore(filePath, { now: () => fixedNow });
  store.loadState();
  store.recordTokenUsage('tk-one', 10, 5, true, 0.01);
  store.recordTokenUsage('tk-two', 2, 1, true);
  store.recordOfficialQuota('test-provider', { remaining: 10 });
  store.recordNewModels('test-provider', ['test/model']);
  store.recordSync('test-provider', 'models', { ok: true, added: ['test/model'], total: 1 });
  store.flushNow({ throwOnError: true });

  const beforeReset = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.ok(beforeReset.officialQuota['test-provider']);
  assert.equal(beforeReset.newModels.length, 1);
  assert.equal(beforeReset.syncStatus['test-provider'].models.status, 'ok');
  assert.equal(store.getSnapshot().tokens.length, 2);

  assert.equal(store.resetTokenUsage('tk-one'), 1);
  const afterReset = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(afterReset.tokens.length, 1);
  assert.equal(afterReset.tokens[0].keyId, 'tk-two');
  assert.ok(afterReset.officialQuota['test-provider']);
  assert.equal(afterReset.newModels.length, 1);
  assert.ok(afterReset.syncStatus['test-provider'].models);
  store.close();
});

test('quota token dates are strict and invalid persisted dates fail closed', (t) => {
  const filePath = path.join(tempDir(t), 'state.json');
  fs.writeFileSync(filePath, JSON.stringify({
    days: { '2026-02-30': { bad: { calls: 99 } } },
    tokens: [
      { keyId: 'bad-day', day: '2026-02-30', calls: 99, tokensIn: 999, tokensOut: 0 },
      { keyId: 'good-day', day: '2026-09-25', calls: 1, tokensIn: 2, tokensOut: 3 },
    ],
  }));
  const store = createQuotaStore(filePath);
  store.loadState();
  assert.equal(store.getTokenUsage('bad-day').rows.length, 0);
  assert.equal(store.getTokenUsage('good-day').total.tokensIn, 2);
  assert.equal(store.exportDays('2026-01-01')['2026-02-30'], undefined);
  store.close();
});
