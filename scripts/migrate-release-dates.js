'use strict';
// 一次性日期治理：用供应商官方日期源回填可核实记录，隔离没有来源的历史日期。
// 默认 dry-run；--apply 才写盘；--providers=name1,name2 只治理指定渠道。
const fs = require('fs');
const path = require('path');
const { loadConfig, saveConfig } = require('../lib/config');
const { createLaunchFeed } = require('../lib/model-launches');
const { releaseMetaFromFeed, applyReleaseMeta } = require('../lib/release-date');

(async () => {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const onlyArg = [...args].find(a => a.startsWith('--providers='));
  const only = onlyArg ? onlyArg.slice('--providers='.length).split(',').map(s => s.trim()).filter(Boolean) : null;
  const cfg = loadConfig();
  const providers = only ? cfg.providers.filter(p => only.includes(p.name)) : cfg.providers;
  const feed = await createLaunchFeed().get(providers, { days: 36500 });
  const byModel = new Map(feed.newModels.map((entry) => [`${entry.provider}/${entry.model}`, entry]));
  const summary = { official: 0, userSpecified: 0, preservedTrusted: 0, legacyRecovered: 0, conflicts: 0, noDate: 0, feedErrors: 0, sourceFailures: 0 };
  const conflictDetails = [];

  for (const provider of providers) {
    const status = feed.launchProviders.find(x => x.provider === provider.name)?.status;
    if (status && !['ok', 'unknown_date', 'partial'].includes(status)) {
      summary.feedErrors++;
      continue;
    }
    for (const model of provider.models || []) {
      const entry = byModel.get(`${provider.name}/${model.id}`);
      const meta = entry ? releaseMetaFromFeed(entry) : null;
      const trusted = model.releasedAt && ['verified', 'user-specified'].includes(model.releasedAtStatus);
      if (meta) {
        if (trusted && model.releasedAt !== meta.releasedAt) {
          summary.conflicts++;
          conflictDetails.push({ provider: provider.name, model: model.id, existing: model.releasedAt, evidence: meta.releasedAt });
        } else if (trusted) {
          summary.preservedTrusted++;
        } else if (applyReleaseMeta(model, meta)) {
          if (meta.releasedAtStatus === 'user-specified') summary.userSpecified++;
          else summary.official++;
          if (model.unverifiedReleasedAt) {
            delete model.unverifiedReleasedAt;
            summary.legacyRecovered++;
          }
        } else {
          summary.noDate++;
        }
      } else if (trusted) {
        summary.preservedTrusted++;
      } else if (model.unverifiedReleasedAt) {
        summary.legacyIsolated = (summary.legacyIsolated || 0) + 1;
        summary.noDate++;
      } else {
        summary.noDate++;
      }
    }
  }

  for (const provider of feed.launchProviders) {
    if (['error', 'stale', 'partial'].includes(provider.status)) summary.sourceFailures++;
  }

  if (!apply) {
    console.log(JSON.stringify({ mode: 'dry-run', ...summary, conflictDetails, launchProviders: feed.launchProviders.length }, null, 2));
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(__dirname, '..', 'backups', `config-pre-release-migration-${stamp}.json`);
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.copyFileSync(require.resolve('../config.json'), backupPath);
  saveConfig(cfg);
  console.log(JSON.stringify({ mode: 'apply', ...summary, conflictDetails, backupPath, launchProviders: feed.launchProviders.length }, null, 2));
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
