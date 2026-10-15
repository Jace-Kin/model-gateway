'use strict';
// validate-config CLI 测试：合法/非法/legacy 迁移、参数解析、报告格式。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_CONFIG_PATH, validateConfigFile, formatReport, parseFileArgument } = require('./scripts/validate-config');

function writeTemp(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-validate-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(content, null, 2) + '\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return file;
}

function baseConfig() {
  return {
    schemaVersion: 2,
    gateway: { host: '127.0.0.1', port: 8787, apiKey: 'sk-gateway-test-0123456789abcdef', adminToken: 'test-admin-token-0123456789' },
    providers: [{
      name: 'fixture', baseURL: 'https://api.example.test/v1', apiKey: 'test-provider-key-123456789',
      weight: 1, enabled: true, models: [{ id: 'fixture/model', type: 'chat' }],
    }],
    chains: { general: ['fixture/model'] },
    tokens: [], aliases: {}, routeGroups: [],
  };
}

test('validateConfigFile returns valid for a good config', (t) => {
  const file = writeTemp(t, baseConfig());
  const report = validateConfigFile(file);
  assert.equal(report.valid, true);
  assert.equal(report.mode, 'current');
  assert.equal(report.unchanged, true);
});

test('validateConfigFile rejects negative prices with exact path', (t) => {
  const cfg = baseConfig();
  cfg.providers[0].models[0].priceIn = -1;
  const file = writeTemp(t, cfg);
  const report = validateConfigFile(file);
  assert.equal(report.valid, false);
  assert.ok(report.errors.some((e) => e.includes('priceIn')), 'errors should include priceIn path');
});

test('validateConfigFile migrates legacy schemaVersion 1 in memory without writing', (t) => {
  const legacy = { schemaVersion: 1, gateway: {}, providers: [], chains: {}, tokens: [], aliases: {}, routeGroups: [] };
  const file = writeTemp(t, legacy);
  const before = fs.readFileSync(file, 'utf8');
  const report = validateConfigFile(file);
  assert.equal(report.valid, true);
  assert.equal(report.mode, 'legacy-migrated-in-memory');
  assert.equal(report.unchanged, true);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'input file must not be modified');
});

test('formatReport emits JSON with redacted secrets', (t) => {
  const file = writeTemp(t, baseConfig());
  const report = validateConfigFile(file);
  const out = formatReport(report);
  assert.ok(out.includes('"valid": true'));
  assert.ok(!out.includes('sk-gateway-test-0123456789abcdef'), 'apiKey must not appear in report');
});

test('parseFileArgument handles --file and defaults', () => {
  assert.equal(parseFileArgument([]), DEFAULT_CONFIG_PATH);
  assert.equal(parseFileArgument(['--file', 'x.json']), path.resolve('x.json'));
  assert.throws(() => parseFileArgument(['--file']), /requires one path/);
  assert.throws(() => parseFileArgument(['--unknown']), /unsupported argument/);
});