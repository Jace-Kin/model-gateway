'use strict';
// 模型/价格同步协调器：从 server.js 抽出的编排逻辑。
// 全部外部依赖通过参数注入（cfg / modelIndex 重建回调 / quota / notify / 网络拉取 / 计时器），
// 使其可在无服务器环境下直接单元测试（消除对 server.js 源码切片的依赖）。
//
// 本模块不持有配置所有权：cfg 通过 getCfg() 读取，模型索引通过 rebuildModelIndex() 回调刷新。

const {
  createSyncHealth,
  gradeModelSync,
  syncIntervalMs,
  nextDueAt,
  addedCount,
  removedCount,
} = require('./sync-health');
const { snapshotPromoStates, diffPromoStates } = require('./promotions');

const MODEL_SYNC_MIN_GAP_MS = 10 * 60 * 1000; // 自动触发最小间隔 10 分钟（防打错 ID 反复拉取）
const MODEL_SYNC_CONCURRENCY = 4; // 分批并发拉取（个别渠道限频，4 并发安全）
const MODEL_SYNC_INITIAL_DELAY_MS = 60 * 1000;
const PRICE_SYNC_INITIAL_DELAY_MS = 30 * 1000;

function directoryReleaseDay(provider, value, now) {
  // 仅 OpenRouter 的目录 created 语义为供应商可用时间
  if (provider !== 'openrouter' || !Number.isSafeInteger(value) || value <= 0) return null;
  const ts = value * 1000;
  if (!Number.isSafeInteger(ts) || ts < Date.UTC(2000, 0, 1) || ts > now) return null;
  return new Date(ts).toISOString().slice(0, 10);
}

function createSyncCoordinator(deps = {}) {
  const {
    getCfg,
    rebuildModelIndex = () => {},
    syncHealth = createSyncHealth(),
    quota,
    notify = { send() {} },
    log = () => {},
    fetchModels,
    planModelSync,
    makeReleaseMeta,
    syncPrices,
    now = () => Date.now(),
    isExternalDisabled = () => false,
    setTimeoutFn = setTimeout,
    setIntervalFn = setInterval,
    clearTimeoutFn = clearTimeout,
    clearIntervalFn = clearInterval,
  } = deps;
  for (const [name, fn] of Object.entries({ getCfg, fetchModels, planModelSync, makeReleaseMeta, syncPrices })) {

    if (typeof fn !== 'function') throw new TypeError(`sync coordinator 缺少依赖: ${name}`);
  }

  let priceSyncRunning = false;
  let modelSyncRunning = false;
  let lastModelSyncAt = 0;
  let syncTimers = [];

  // 路由组失效引用检测：模型被上游下架后，组会静默缩水（4 个模型悄悄变 3 个），
  // 管理台上看不出异常。这里显式点名，避免"组还在、模型少了"无人察觉。
  // 结果同时暴露给管理台，供渠道页/链路页展示。
  function auditRouteGroups() {
    const cfg = getCfg();
    const available = new Set();
    for (const p of cfg.providers || []) {
      if (p.enabled === false) continue;
      for (const m of p.models || []) available.add(`${p.name}/${m.id}`);
    }
    const report = [];
    for (const g of cfg.routeGroups || []) {
      const refs = Array.isArray(g.models) ? g.models : [];
      const missing = refs.filter((id) => !available.has(id));
      report.push({
        id: g.id,
        name: g.name,
        total: refs.length,
        resolved: refs.length - missing.length,
        missing,
        active: !!g.active,
      });
      if (missing.length) {
        log(`⚠ 路由组「${g.name}」引用失效模型 ${missing.length} 个：${missing.join(', ')}`);
      }
    }
    routeGroupAudit = report;
    const broken = report.filter((r) => r.missing.length);
    if (broken.length) {
      notify.send(
        'route_group_drift',
        `⚠ 路由组引用失效（${broken.length} 个）`,
        broken.map((r) => `${r.name}：${r.missing.length}/${r.total} 个模型已下线`).join('\n'),
        { key: 'route_group_drift' }
      );
    }
    return report;
  }
  let routeGroupAudit = [];

  async function runPriceSync(trigger = 'auto') {
    if (priceSyncRunning) return { ok: false, error: '同步进行中' };
    syncHealth.prices.running = true;
    syncHealth.prices.status = 'running';
    syncHealth.prices.lastAttemptAt = new Date(now()).toISOString();
    syncHealth.prices.lastError = null;
    priceSyncRunning = true;
    let syncResult = null;
    try {
      const cfg = getCfg();
      const promoBefore = snapshotPromoStates(cfg);
      const r = await syncPrices(cfg, log, (provider, result) => quota.recordSync(provider, 'prices', result));
      syncResult = r;
      if (r.ok) {
        deps.persistConfig?.();
        rebuildModelIndex();
        if (trigger === 'manual') r.saved = true;
        // 促销变化通知：活动开始/结束推送 webhook（汇总一条，force 发送）
        const changes = diffPromoStates(cfg, promoBefore, now());
        if (changes.started.length) {
          notify.send('promo_started', `⚡ 新增促销活动（${changes.started.length}）`, changes.started.map((c) => `${c.qualified}${c.text ? ` · ${c.text}` : ''}`).join('\n'), { force: true });
        }
        if (changes.ended.length) {
          notify.send('promo_ended', `✅ 促销活动结束（${changes.ended.length}）`, changes.ended.map((c) => `${c.qualified}${c.text ? ` · ${c.text}` : ''}`).join('\n'), { force: true });
        }
      } else if (trigger === 'auto') {
        const hours = (syncIntervalMs(cfg, 'prices') / 3600000).toFixed(2).replace(/\.?0+$/, '');
        log(`💰 价格同步失败: ${r.error}（约 ${hours} 小时后自动重试，可在模型库页手动触发）`);
      }
      return r;
    } finally {
      priceSyncRunning = false;
      syncHealth.prices.running = false;
      const failed = !syncResult || syncResult.ok === false;
      if (failed) {
        syncHealth.prices.status = 'error';
        syncHealth.prices.lastFailureAt = new Date(now()).toISOString();
        syncHealth.prices.lastError = syncResult?.error || '价格同步失败';
      } else {
        syncHealth.prices.status = 'ok';
        syncHealth.prices.lastSuccessAt = new Date(now()).toISOString();
        syncHealth.prices.lastError = null;
      }
      syncHealth.prices.nextDueAt = nextDueAt(getCfg(), 'prices', now());
    }
  }

  async function runModelSync(providerName = null, trigger = 'auto', options = {}) {
    if (modelSyncRunning) return { ok: false, error: '同步进行中', results: [] };
    if (trigger === 'auto' && now() - lastModelSyncAt < MODEL_SYNC_MIN_GAP_MS) {
      return { ok: false, throttled: true, error: '距上次自动同步不足 10 分钟', results: [] };
    }
    syncHealth.models.running = true;
    syncHealth.models.status = 'running';
    syncHealth.models.lastAttemptAt = new Date(now()).toISOString();
    syncHealth.models.lastError = null;
    modelSyncRunning = true;
    lastModelSyncAt = now();
    const syncResults = [];
    try {
      const cfg = getCfg();
      const targets = providerName
        ? cfg.providers.filter((p) => p.name === providerName)
        : cfg.providers.filter((p) => p.enabled);
      const results = syncResults;
      for (let gi = 0; gi < targets.length; gi += MODEL_SYNC_CONCURRENCY) {
        const batch = targets.slice(gi, gi + MODEL_SYNC_CONCURRENCY);
        await Promise.all(batch.map(async (p, bi) => {
          const ri = gi + bi;
          const r = { provider: p.name, ok: false, added: [], stale: [], removalBlocked: [], removed: [], total: 0 };
          try {
            if (!p.apiKey && !(p.keys && p.keys.length) && p.name !== 'modelscope') {
              results[ri] = { provider: p.name, ok: false, skipped: true, added: [], removed: [], total: (p.models || []).length, error: '未配置 Key，跳过模型同步' };
              quota.recordSync(p.name, 'models', results[ri]);
              return;
            }
            const { models: upstreamIds, createdMap } = await fetchModels(p, 20000);
            const wanted = p.freeOnly ? upstreamIds.filter((id) => /(:free|-free)$/i.test(id)) : upstreamIds;
            const planned = planModelSync(p.models || [], wanted, {
              prune: options.prune === true,
              manualPrune: trigger === 'manual' && options.prune === true,
              now: now(),
              trusted: true,
            });
            if (planned.skipped) {
              r.ok = true;
              r.skipped = true;
              r.reason = planned.reason;
              r.total = (p.models || []).length;
            } else {
              for (const id of planned.added) {
                const validDate = directoryReleaseDay(p.name, createdMap?.[id], now());
                const releaseMeta = validDate ? makeReleaseMeta({ date: validDate, basis: 'supplier_directory_created', sourceURL: 'https://openrouter.ai/api/v1/models', status: 'verified', precision: 'day' }) : null;
                const model = planned.models.find((item) => item.id === id);
                if (model && releaseMeta) Object.assign(model, releaseMeta);
              }
              for (const id of wanted) {
                const validDate = directoryReleaseDay(p.name, createdMap?.[id], now());
                const model = planned.models.find((item) => item.id === id);
                if (validDate && model && !model.releasedAt) Object.assign(model, makeReleaseMeta({ date: validDate, basis: 'supplier_directory_created', sourceURL: 'https://openrouter.ai/api/v1/models', status: 'verified', precision: 'day' }));
              }
              p.models = planned.models;
              r.added = planned.added;
              r.stale = planned.stale;
              r.removalBlocked = planned.removalBlocked;
              r.removed = planned.removed;
              r.ok = true;
              r.total = p.models.length;
            }
          } catch (e) {
            r.error = e.message;
          }
          const syncState = quota.recordSync(p.name, 'models', r);
          if (!r.ok) log(`⚙ 模型同步 ${p.name}: ${syncState.error}`);
          results[ri] = r;
        }));
      }
      deps.persistConfig?.();
      rebuildModelIndex();
      // 路由组引用失效检测（模型下架后组会静默缩水，需显式告警）
      auditRouteGroups();
      // 新模型上架事件：工作台首页/模型库展示近 7 天（quota.newModels 持久化）
      for (const r of results) {
        if (r.ok && r.added.length) quota.recordNewModels(r.provider, r.added);
      }
      // 新模型上架 webhook 通知（汇总一条，force 发送）
      const newOnes = results.filter((r) => r.ok && r.added.length);
      if (newOnes.length) {
        notify.send('new_models', '🆕 新模型上架', newOnes.map((r) => r.provider + ': ' + r.added.join(', ')).join('\n'), { force: true });
      }
      const totalAdded = results.reduce((s, r) => s + addedCount(r), 0);
      const totalRemoved = results.reduce((s, r) => s + removedCount(r), 0);
      log(`⚙ 模型同步完成：新增 ${totalAdded}，移除 ${totalRemoved}（${results.filter((r) => r.ok).length}/${results.length} 家成功）`);
      if (totalAdded > 0 && trigger === 'auto') {
        // 新模型即时定价（不等价格周期）
        await runPriceSync('auto');
      }
      return { results, totalAdded, totalRemoved };
    } finally {
      modelSyncRunning = false;
      syncHealth.models.running = false;
      const graded = gradeModelSync(syncResults);
      syncHealth.models.status = graded.status;
      syncHealth.models.lastError = graded.lastError;
      if (graded.status === 'ok') syncHealth.models.lastSuccessAt = new Date(now()).toISOString();
      else syncHealth.models.lastFailureAt = new Date(now()).toISOString();
      syncHealth.models.nextDueAt = nextDueAt(getCfg(), 'models', now());
    }
  }

  // 可重入：设置保存修改间隔或配置热重载后调用，先清旧定时器再重建
  function scheduleSyncs() {
    for (const t of syncTimers) { clearTimeoutFn(t); clearIntervalFn(t); }
    syncTimers = [];
    if (isExternalDisabled()) return;
    const cfg = getCfg();
    const modelIntervalMs = syncIntervalMs(cfg, 'models');
    const priceIntervalMs = syncIntervalMs(cfg, 'prices');
    syncTimers.push(setTimeoutFn(() => runModelSync(null, 'auto').catch(() => {}), MODEL_SYNC_INITIAL_DELAY_MS).unref?.());
    syncTimers.push(setIntervalFn(() => runModelSync(null, 'auto').catch(() => {}), modelIntervalMs).unref?.());
    syncTimers.push(setTimeoutFn(() => runPriceSync('auto').catch(() => {}), PRICE_SYNC_INITIAL_DELAY_MS).unref?.());
    syncTimers.push(setIntervalFn(() => runPriceSync('auto').catch(() => {}), priceIntervalMs).unref?.());
  }

  function stopTimers() {
    for (const t of syncTimers) { clearTimeoutFn(t); clearIntervalFn(t); }
    syncTimers = [];
  }

  return { runModelSync, runPriceSync, scheduleSyncs, stopTimers, directoryReleaseDay, syncHealth, isPriceSyncRunning: () => priceSyncRunning, isModelSyncRunning: () => modelSyncRunning, auditRouteGroups, getRouteGroupAudit: () => routeGroupAudit };
}

module.exports = { createSyncCoordinator, directoryReleaseDay, MODEL_SYNC_MIN_GAP_MS, MODEL_SYNC_CONCURRENCY };
