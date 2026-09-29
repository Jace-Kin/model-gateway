'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const cfg = require('./config.json');

async function get(url, headers = {}) {
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.text();
}
const strip = text => text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
async function main() {
  const sources = {
    google: 'https://ai.google.dev/gemini-api/docs/changelog?hl=en',
    openrouter: 'https://openrouter.ai/api/v1/models',
    bailian: 'https://help.aliyun.com/zh/model-studio/newly-released-models',
  };
  const report = { checkedAt: new Date().toISOString(), sources: {}, comparisons: [], limitations: [] };
  const bodies = {};
  await Promise.all(Object.entries(sources).map(async ([name, url]) => {
    try {
      bodies[name] = await get(url);
      report.sources[name] = { url, status: 'fetched-live', bytes: Buffer.byteLength(bodies[name]) };
    } catch (error) {
      report.sources[name] = { url, status: 'failed', error: error.message };
    }
  }));
  const state = JSON.parse(await get('http://127.0.0.1:8787/admin/api/state', { 'x-admin-token': cfg.gateway.adminToken }));
  report.gatewayCheckedAt = state.launchCheckedAt;
  const cutoff = Date.parse(state.launchCheckedAt) - 7 * 86400000;
  const end = Date.parse(state.launchCheckedAt);
  if (bodies.openrouter) {
    const rows = JSON.parse(bodies.openrouter).data;
    const expected = rows.filter(m => m.created * 1000 >= cutoff && m.created * 1000 <= end && (!Array.isArray(m.architecture?.output_modalities) || m.architecture.output_modalities.includes('text')));
    const actual = state.newModels.filter(m => m.provider === 'openrouter');
    report.comparisons.push({ provider: 'openrouter', expectedCount: expected.length, gatewayCount: actual.length,
      missing: expected.filter(m => !actual.some(e => e.model === m.id)).map(m => m.id),
      unexpected: actual.filter(e => !expected.some(m => m.id === e.model)).map(e => e.model),
      records: actual.map(e => { const upstream = rows.find(m => m.id === e.model); return { model: e.model, gatewayDate: e.launchedAt, officialCreated: upstream?.created, match: !!upstream && upstream.created * 1000 === e.ts }; }),
    });
  }
  if (bodies.google) {
    const html = bodies.google;
    const dateStart = html.indexOf('id="09-15-2026"');
    const nextDate = html.indexOf('<h2 ', dateStart + 1);
    const section = html.slice(dateStart, nextDate < 0 ? undefined : nextDate);
    const records = ['gemini-3.8-live', 'gemini-3.8-live-extended-thinking'].map(model => {
      const upstream = section.includes('>' + model + '</code>') && /Released two new audio-to-audio models/.test(strip(section));
      const actual = state.newModels.find(e => e.provider === 'google' && e.model === model);
      return { model, officialDate: '2026-09-15', upstreamPresent: upstream, gatewayDate: actual?.launchedAt || null,
        match: upstream && actual?.launchedAt?.slice(0, 10) === '2026-09-15' && actual.datePrecision === 'day' };
    });
    report.comparisons.push({ provider: 'google', quote: strip(section).slice(0, 1700), records });
    report.limitations.push('Google: exact September 15 announcement and gateway items checked; not an exhaustive historical first-ID audit.');
  }
  if (bodies.bailian) {
    const html = bodies.bailian;
    const rows = [...html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)].map(m => m[0]);
    const matches = rows.filter(row => row.includes('<code>deepseek-v4.1-flash</code>') && row.includes('2026-09-13'));
    const actual = state.newModels.find(e => e.provider === 'bailian' && e.model === 'deepseek-v4.1-flash');
    report.comparisons.push({ provider: 'bailian', sourceHasLaunchSection: html.includes('模型上架'), officialDate: '2026-09-13', matchingRows: matches.length, quote: strip(matches[0] || '').slice(0, 900), records: [{ model: 'deepseek-v4.1-flash', gatewayDate: actual?.launchedAt || null, match: matches.length > 0 && actual?.launchedAt?.slice(0, 10) === '2026-09-13' && actual.datePrecision === 'day' }] });
    report.sameModelOtherChannels = [...state.newModels, ...state.directoryModels].filter(e => /deepseek.*v4[.]1.*flash/i.test(e.model)).map(e => ({ provider: e.provider, model: e.model, launchedAt: e.launchedAt, createdAt: e.createdAt, sourceURL: e.sourceURL }));
  }
  report.providerStatuses = state.launchProviders.map(p => ({ provider: p.provider, status: p.status, dateVerified: p.dateVerified, count: p.count, checkedAt: p.checkedAt, error: p.error }));
  report.limitations.push('Official sources are fetched directly in this run; gateway state uses its normal 5-minute source cache. Unknown dates do not establish absence of an announcement. Bailian launch evidence does not verify ModelScope launch time.');
  const out = 'launch-live-verification.json';
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  for (const result of report.comparisons) {
    assert.ok(result.records.every(r => r.match), result.provider + ' record mismatch');
    assert.equal(result.missing?.length || 0, 0, result.provider + ' missing models');
    assert.equal(result.unexpected?.length || 0, 0, result.provider + ' unexpected models');
  }
  assert.equal(Object.values(report.sources).filter(s => s.status === 'failed').length, 0, 'One or more official sources could not be fetched');
}
main().catch(error => { console.error('Verification failed:', error.message); process.exitCode = 1; });
