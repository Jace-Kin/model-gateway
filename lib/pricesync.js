'use strict';
// ============ 模型价格自动同步（严格渠道治理） ============
// OpenRouter /api/v1/models 只可治理 openrouter 渠道的正式价格与免费状态。
// LiteLLM 只提供 context/output 等非价格元数据，永不写 priceIn/priceOut/promoFree。
// provider.docs 只可由本渠道自有源写价；docs.from 跨渠道借用只允许元数据/不参与。

const https = require('https');
const {
  syncProviderDocs,
  makePriceEvidence,
  refreshEvidenceState,
  markEvidenceAttempt,
  DEFAULT_PRICE_TTL_MS,
} = require('./docsprice');

const NO_TOKEN_PRICE = new Set(['ms-free-tier', 'hf-credits', 'nim-credits', 'no-public-price']);
const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';

function fetchJson(url, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'GET', headers: { 'User-Agent': 'model-gateway' }, timeout: timeoutMs },
      (res) => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); } catch (e) { reject(e); } });
      }
    );
    req.on('timeout', () => req.destroy(new Error('拉取超时')));
    req.on('error', reject);
    req.end();
  });
}

function keysFor(id) {
  const last = String(id || '').toLowerCase().split('/').pop();
  const keys = [last];
  if (last.endsWith(':free')) keys.push(last.slice(0, -5));
  return keys;
}

function buildPriceIndexes(openrouterPayload, litellmPayload) {
  const openrouter = new Map();
  const litellm = new Map();
  for (const m of openrouterPayload?.data || []) {
    const p = m.pricing || {};
    const rawIn = Number(p.prompt), rawOut = Number(p.completion);
    const pin = Number.isFinite(rawIn) && rawIn >= 0 ? Number((rawIn * 1e6).toFixed(6)) : null;
    const pout = Number.isFinite(rawOut) && rawOut >= 0 ? Number((rawOut * 1e6).toFixed(6)) : null;
    const entry = {
      priceIn: pin,
      priceOut: pout,
      context: m.context_length || null,
      output: m.max_completion_tokens || null,
    };
    const last = String(m.id).toLowerCase().split('/').pop();
    if (last.endsWith(':free')) openrouter.set(last, entry);
    else for (const k of keysFor(m.id)) if (!openrouter.has(k)) openrouter.set(k, entry);
  }
  const entries = Object.entries(litellmPayload || {}).filter(([, e]) => e && typeof e === 'object');
  // 纯名键优先，带供应商前缀的键只补缺；价格字段在此剥离，只保留元数据。
  for (const pass of [false, true]) {
    for (const [key, e] of entries) {
      if (key.includes('/') !== pass) continue;
      const bare = key.toLowerCase().split('/').pop();
      if (litellm.has(bare)) continue;
      litellm.set(bare, {
        context: e.max_input_tokens || e.max_tokens || null,
        output: e.max_output_tokens || null,
      });
    }
  }
  return { openrouter, litellm };
}

function lookupIndex(index, id) {
  for (const key of keysFor(id)) {
    const value = index.get(key);
    if (value) return value;
  }
  return null;
}

function isOpenRouter(provider) {
  return String(provider?.name || '').trim().toLowerCase() === 'openrouter';
}

function setMetadata(model, hit, evidence) {
  if (!hit || !evidence) return false;
  let touched = false;
  if (!model.context && hit.context) { model.context = hit.context; touched = true; }
  if (!model.output && hit.output) { model.output = hit.output; touched = true; }
  model.metadataEvidence = refreshEvidenceState(evidence, evidence.fetchedAt);
  return touched;
}

function markProviderSourceFailure(cfg, source, error, at) {
  for (const provider of cfg.providers || []) {
    for (const model of provider.models || []) {
      if (source === 'openrouter' && isOpenRouter(provider) && model.priceEvidence?.source === 'openrouter') {
        model.priceEvidence = markEvidenceAttempt(model.priceEvidence, model.priceEvidence, 'failed', error, at);
      } else if (source === 'litellm' && model.metadataEvidence?.source === 'litellm') {
        model.metadataEvidence = markEvidenceAttempt(model.metadataEvidence, model.metadataEvidence, 'failed', error, at);
      }
    }
  }
}

async function syncPrices(cfg, log = () => {}, onProvider = () => {}, options = {}) {
  if (typeof log !== 'function') log = () => {};
  if (typeof onProvider !== 'function') onProvider = () => {};
  const startedMs = Date.now();
  const parsedNow = options.now instanceof Date
    ? options.now.getTime()
    : (typeof options.now === 'string' ? Date.parse(options.now) : Number(options.now || startedMs));
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : startedMs;
  const fetchOpenrouter = options.fetchOpenrouter || (() => fetchJson(OPENROUTER_URL, options.timeoutMs));
  const fetchLitellm = options.fetchLitellm || (() => fetchJson(LITELLM_URL, options.timeoutMs));
  const [orRes, llmRes] = await Promise.allSettled([fetchOpenrouter(), fetchLitellm()]);
  const result = { ok: false, updated: 0, priced: 0, ctxFilled: 0, missed: [], sources: [], sourceStatus: {} };

  if (orRes.status === 'fulfilled') result.sources.push('openrouter');
  else result.sourceStatus.openrouter = { ok: false, error: String(orRes.reason?.message || orRes.reason) };
  if (llmRes.status === 'fulfilled') result.sources.push('litellm');
  else result.sourceStatus.litellm = { ok: false, error: String(llmRes.reason?.message || llmRes.reason) };
  if (!result.sources.length) {
    markProviderSourceFailure(cfg, 'openrouter', result.sourceStatus.openrouter.error, nowMs);
    markProviderSourceFailure(cfg, 'litellm', result.sourceStatus.litellm.error, nowMs);
    result.error = '两个数据源都拉取失败；已保留 last-known-good';
    return result;
  }

  const indexes = buildPriceIndexes(
    orRes.status === 'fulfilled' ? orRes.value : null,
    llmRes.status === 'fulfilled' ? llmRes.value : null,
  );
  const litellmEvidence = llmRes.status === 'fulfilled' ? makePriceEvidence({
    source: 'litellm', sourceUrl: LITELLM_URL, fetchedAt: nowMs, ttlMs: options.ttlMs || DEFAULT_PRICE_TTL_MS,
  }) : null;
  const openrouterEvidence = orRes.status === 'fulfilled' ? makePriceEvidence({
    source: 'openrouter', sourceUrl: OPENROUTER_URL, sourceChannel: 'openrouter', fetchedAt: nowMs, ttlMs: options.ttlMs || DEFAULT_PRICE_TTL_MS,
  }) : null;

  for (const p of cfg.providers || []) {
    const ownSource = p.enabled !== false && !!(p.docs?.url || p.docs?.from || p.docs?.type || p.docsUrl);
    if (ownSource) {
      let docs = p.docs || { type: 'baidocs', url: p.docsUrl };
      if (docs.type === 'modelsapi' && (!docs.from || docs.from === 'self')) {
        const src = p;
        docs = { ...docs, url: src.baseURL, apiKey: src.apiKey || (src.keys && src.keys[0]) || '' };
      }
      try {
        const own = await syncProviderDocs({ ...p, docs }, log, { now: nowMs, ttlMs: options.ttlMs });
        onProvider(p.name, { ...own, error: own.err, total: (p.models || []).length });
      } catch (e) {
        onProvider(p.name, { ok: false, error: e.message, total: (p.models || []).length });
      }
    } else if (p.enabled !== false) {
      onProvider(p.name, { ok: false, skipped: true, error: '未配置自有价格源', total: (p.models || []).length });
    }

    for (const m of p.models || []) {
      const metadataHit = lookupIndex(indexes.litellm, m.id);
      const priceHit = isOpenRouter(p) ? lookupIndex(indexes.openrouter, m.id) : null;
      if (!metadataHit && !priceHit) {
        if (result.missed.length < 30) result.missed.push(`${p.name}/${m.id}`);
        continue;
      }
      let touched = false;
      const metadataSource = metadataHit ? litellmEvidence : (priceHit ? openrouterEvidence : null);
      if (setMetadata(m, metadataHit || priceHit, metadataSource)) { result.ctxFilled++; touched = true; }

      if (!priceHit) continue;
      const protectedPriceMode = NO_TOKEN_PRICE.has(m.priceSource)
        && !(isOpenRouter(p) && m.priceSource === 'no-public-price');
      if (protectedPriceMode) continue;
      const hasFormalPrice = m.priceIn != null || m.priceOut != null;
      const manuallyPriced = hasFormalPrice && m.priceSource !== 'auto';
      if (!manuallyPriced) {
        const nextIn = priceHit.priceIn, nextOut = priceHit.priceOut;
        if (nextIn != null || nextOut != null) {
          const inputChanged = nextIn != null && m.priceIn !== nextIn;
          const outputChanged = nextOut != null && m.priceOut !== nextOut;
          if (inputChanged || outputChanged) {
            if (inputChanged) m.priceIn = nextIn;
            if (outputChanged) m.priceOut = nextOut;
            m.priceSource = 'auto';
            result.priced++;
            touched = true;
          }
          m.priceEvidence = { ...refreshEvidenceState(openrouterEvidence, nowMs), lastAttemptStatus: 'success' };
        }
      }
      if (touched) result.updated++;
    }
  }
  if (orRes.status === 'rejected') markProviderSourceFailure(cfg, 'openrouter', result.sourceStatus.openrouter.error, nowMs);
  if (llmRes.status === 'rejected') markProviderSourceFailure(cfg, 'litellm', result.sourceStatus.litellm.error, nowMs);
  result.ok = true;
  result.ms = Date.now() - startedMs;
  if (log) log(`💰 价格同步完成: 更新 ${result.updated} 条（OpenRouter 正式定价 ${result.priced}，LiteLLM 元数据补全 ${result.ctxFilled}），未匹配 ${result.missed.length}+，来源 ${result.sources.join('+')}，耗时 ${result.ms}ms`);
  return result;
}

module.exports = {
  syncPrices,
  fetchJson,
  keysFor,
  buildPriceIndexes,
  lookupIndex,
  setMetadata,
  isOpenRouter,
  NO_TOKEN_PRICE,
  OPENROUTER_URL,
  LITELLM_URL,
};
