'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf8'));
// config.json 含本地凭据且被 .gitignore 排除；CI 没有该文件，验收测试应显式跳过而不是报错。
const HAS_LOCAL_CONFIG = fs.existsSync(path.join(__dirname, 'config.json'));
const CONFIG_REQUIRED = '需要本地 config.json（含凭据、不入库），仅在本地运行';
const localTest = (name, fn) => (HAS_LOCAL_CONFIG ? test(name, fn) : test(name, { skip: CONFIG_REQUIRED }, () => {}));
const cfg = HAS_LOCAL_CONFIG ? read('config.json') : { providers: [] };
const native = read('launch-evidence-native.json');
const zenmux = read('launch-evidence-zenmux-final.json');
const remaining = read('launch-evidence-remaining-final.json');
const other = read('launch-evidence-nim-sensenova-dots.json');
const live = read('launch-live-verification.json');
const remainingNames = { huggingface: 'HuggingFace Router', modelscope: 'ModelScope API Inference', agnes: 'Agnes', bai: 'B.AI', tokenrouter: 'TokenRouter', orcarouter: 'OrcaRouter', unisound: 'Unisound', cavoti: 'Cavoti', atria: 'Atria', aihubmix: 'AIHubMix', deepseek: 'DeepSeek', moonshot: 'Moonshot AI', stepfun: 'StepFun', minimax: 'MiniMax', together: 'Together AI', novita: 'Novita AI', groq: 'Groq', fireworks: 'Fireworks AI', deepinfra: 'DeepInfra' };
const otherNames = { nvidia: 'nvidia-nim', sensenova: 'sensenova', dots: 'dots-askdiandian' };
const nativeNames = { google: 'gemini', bailian: 'bailian', zai: 'zai', bigmodel: 'bigmodel', siliconflow: 'siliconflow' };
const url = value => {
  assert.equal(typeof value, 'string', 'source URL required');
  assert.equal(new URL(value).protocol, 'https:', 'official source must use HTTPS');
};
const nonempty = (value, label) => assert.ok(typeof value === 'string' && value.trim().length > 15, label);
const date = value => {
  assert.match(value || '', /^\d{4}-\d{2}-\d{2}(?:T.*)?$/);
  assert.ok(Number.isFinite(Date.parse(value)), 'valid evidence date required');
};
const outcomes = [];

for (const provider of cfg.providers) localTest(`evidence acceptance: ${provider.name}`, () => {
  if (provider.enabled === false) {
    const snapshot = live.providerStatuses.find(p => p.provider === provider.name);
    assert.equal(snapshot?.status, 'disabled');
    assert.equal(snapshot.count, 0);
    assert.equal(snapshot.checkedAt, null);
    outcomes.push({ provider: provider.name, outcome: 'disabled_by_configuration' });
    return;
  }
  if (provider.name === 'openrouter') {
    url(live.sources.openrouter.url);
    const comparison = live.comparisons.find(p => p.provider === provider.name);
    assert.ok(comparison.records.length > 0);
    assert.equal(comparison.missing.length, 0);
    assert.equal(comparison.unexpected.length, 0);
    for (const record of comparison.records) {
      assert.equal(record.match, true);
      date(record.gatewayDate);
      assert.equal(Date.parse(record.gatewayDate), record.officialCreated * 1000);
    }
    outcomes.push({ provider: provider.name, outcome: 'verified_records', count: comparison.records.length });
    return;
  }
  if (nativeNames[provider.name]) {
    const evidence = native[nativeNames[provider.name]];
    assert.ok(evidence, 'native evidence missing');
    url(evidence.sourceURL);
    assert.equal(evidence.status, 'verified');
    nonempty(evidence.reason, 'official source review reason required');
    assert.ok(Array.isArray(evidence.records));
    for (const record of evidence.records) {
      nonempty(record.quote, 'official quote required');
      url(record.sourceURL);
      date(record.launchedAt);
      assert.ok(record.model);
      const comparison = live.comparisons.find(p => p.provider === provider.name);
      assert.ok(comparison?.records.some(r => r.model === record.model && r.match === true), 'independent live comparison missing');
    }
    outcomes.push({ provider: provider.name, outcome: evidence.records.length ? 'verified_records' : 'reviewed_source_no_in_window_record', count: evidence.records.length });
    return;
  }
  if (provider.name === 'zenmux') {
    assert.equal(zenmux.meta.modelLaunchDatesStatus, 'unverified');
    url(zenmux.sources.changelogPage);
    assert.match(zenmux.conclusion, /Official changelog retrieval.*verified/);
    assert.ok(zenmux.remainingBlockers.length > 0);
    zenmux.remainingBlockers.forEach(b => nonempty(b, 'documented blocker required'));
    assert.equal(zenmux.records.length, 0);
    assert.ok(provider.models.length > 0, 'Zenmux publish-time acceptance requires configured models');
    assert.ok(provider.models.every(model => model.releasedAt && model.releasedAtSource === 'supplier_publish_time'), 'Zenmux Publish time must be accepted as supplier_publish_time');
    assert.equal(zenmux.fieldSemantics.publish_time.firstAvailabilityOnZenmuxStatus, 'unverified');
    outcomes.push({ provider: provider.name, outcome: 'accepted_publish_time_investigation_complete_coverage_limited' });
    return;
  }
  if (otherNames[provider.name]) {
    const evidence = other.channels.find(c => c.channel === otherNames[provider.name]);
    assert.equal(evidence?.status, 'unverified');
    assert.equal(evidence.launchDate, null);
    nonempty(evidence.summary, 'blocker description required');
    assert.ok(evidence.checkedURLs.length > 0);
    evidence.checkedURLs.forEach(source => { url(source.url); assert.ok(typeof source.result === 'string' && source.result.trim().length > 0, 'source observation required'); });
    assert.equal(evidence.inWindowRecords.length, 0);
    outcomes.push({ provider: provider.name, outcome: 'documented_blocker' });
    return;
  }
  const evidence = remaining.channels[remainingNames[provider.name]];
  assert.ok(evidence, 'configured provider has no final evidence mapping');
  url(evidence.sourceURL);
  assert.match(evidence.result, /^unverified/);
  nonempty(evidence.blocker, 'documented blocker required');
  nonempty(evidence.coverageLimit, 'research scope limit required');
  if (provider.name === 'orcarouter') {
    assert.equal(evidence.availabilityAnnouncementVerified, true);
    for (const record of evidence.evidence) {
      assert.equal(record.launchedAt, null, 'availability announcement must not claim first launch');
      date(record.announcementDate);
    }
  }
  outcomes.push({ provider: provider.name, outcome: 'documented_blocker' });
});

localTest('acceptance totals are explicit and not equivalent to full launch-date coverage', () => {
  assert.equal(outcomes.length, cfg.providers.length);
  assert.equal(new Set(outcomes.map(p => p.provider)).size, cfg.providers.length);
  const counts = outcomes.reduce((result, item) => {
    result[item.outcome] = (result[item.outcome] || 0) + 1;
    return result;
  }, {});
  const fullLaunchDateCoverage = counts.verified_records === cfg.providers.length;
  assert.equal(counts.accepted_publish_time_investigation_complete_coverage_limited, 1);
  assert.equal(fullLaunchDateCoverage, false);
  console.log(JSON.stringify({
    evidenceAccountingComplete: true,
    zenmuxPublishTimeAccepted: true,
    zenmuxInvestigationComplete: true,
    fullLaunchDateCoverage,
    coverageClaim: 'investigation_complete_not_equivalent_to_full_coverage',
    configuredProviders: cfg.providers.length,
    counts,
  }, null, 2));
});
