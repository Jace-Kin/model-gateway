'use strict';
// ============ 供应商官方数据源价格/促销同步（多适配器） ============
// provider.docs 配置项三选一：
//   { type:'baidocs', url:'https://docs.b.ai' }           —— b.ai Docusaurus：标准价表 + 促销卡片 + 详情页发布日期
//   { type:'oneapi',  url:'https://api.orcarouter.ai' }    —— one-api/new-api 系 JSON：GET /api/pricing
//                                                            model_ratio(USD/1M)=ratio*2（quota_type=0 按 ratio，=1 按 model_price/次），
//                                                            is_free_tier=限时免费，timed_pricing.windows=分时段倍率，created=发布时间戳
//   { type:'markdown', url:'https://docs.z.ai/guides/overview/pricing.md' } —— Markdown 价格表（Mintlify .md 源，
//                                                            支持划线原价折扣、Free 单元格、$N.NN 或 ¥N/百万 tokens）
// 写入模型条目：priceIn/priceOut + priceSource:'doc'|'promo' + promoFree/promoDiscount/promoText + 已核实发布日期元数据。
// priceSource 非 auto 的条目不会被 OpenRouter/LiteLLM 通用价覆盖；促销撤销后自动恢复标准价。

const fs = require('fs');
const https = require('https');
const path = require('path');
const { makeReleaseMeta, applyReleaseMeta } = require('./release-date');

const DEFAULT_PRICE_TTL_MS = 24 * 60 * 60 * 1000;

function timeMs(value, fallback = Date.now()) {
  const parsed = value instanceof Date
    ? value.getTime()
    : (typeof value === 'string' ? Date.parse(value) : Number(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isCrossChannelDocs(provider, docs) {
  const from = docs && docs.from;
  return !!from && from !== 'self' && from !== provider?.name;
}

// 正式价格/免费状态只能来自本渠道自有数据源。跨渠道借用只允许未来扩展纯元数据。
function canWritePriceFromDocs(provider, docs) {
  return !isCrossChannelDocs(provider, docs);
}

function makePriceEvidence({ source, sourceUrl = null, sourceChannel = null, fetchedAt, ttlMs = DEFAULT_PRICE_TTL_MS }) {
  const fetchedMs = fetchedAt instanceof Date
    ? fetchedAt.getTime()
    : (typeof fetchedAt === 'string' ? Date.parse(fetchedAt) : Number(fetchedAt));
  const nowMs = Number.isFinite(fetchedMs) ? fetchedMs : Date.now();
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_PRICE_TTL_MS;
  const fetchedIso = new Date(nowMs).toISOString();
  return {
    source: String(source || 'unknown'),
    sourceUrl: sourceUrl || null,
    sourceChannel: sourceChannel || null,
    fetchedAt: fetchedIso,
    lastAttemptAt: fetchedIso,
    lastSuccessAt: fetchedIso,
    ttlMs: ttl,
    expiresAt: new Date(nowMs + ttl).toISOString(),
    status: 'fresh',
    stale: false,
  };
}

function normalizeNonNegativePrice(value) {
  if (value == null || value === '') return { value: null, invalid: false };
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return { value: null, invalid: true };
  return { value: numeric, invalid: false };
}

function sanitizePriceRecord(record) {
  if (!record || typeof record !== 'object') return { record, invalid: 0 };
  const input = normalizeNonNegativePrice(record.priceIn);
  const output = normalizeNonNegativePrice(record.priceOut);
  return {
    record: { ...record, priceIn: input.value, priceOut: output.value },
    invalid: Number(input.invalid) + Number(output.invalid),
  };
}

function sanitizePriceResult(result, r) {
  const next = { ...(result || {}) };
  let invalid = 0;
  for (const key of ['std', 'promoPrice']) {
    if (!next[key]) continue;
    const sanitized = sanitizePriceRecord(next[key]);
    next[key] = sanitized.record;
    invalid += sanitized.invalid;
  }
  if (invalid) r.invalidPrices = (r.invalidPrices || 0) + invalid;
  const hasPrice = [next.std, next.promoPrice].some((record) => record && (record.priceIn != null || record.priceOut != null));
  if (invalid && !hasPrice) {
    const releaseMeta = next.std?.releaseMeta || next.promoPrice?.releaseMeta || next.releaseMeta;
    delete next.std;
    delete next.promoPrice;
    delete next.discount;
    next.none = true;
    next.keepAuto = true;
    if (releaseMeta) next.releaseMeta = releaseMeta;
  }
  return next;
}

// 把 "December 31, 2026" 这类官方限时价截止文案解析为当天 UTC 末尾（23:59:59.999）。
// 显式拼 UTC 避免本地时区导致活动提前/延后一天判定。
function parsePromoEndDate(value) {
  const match = String(value || '').trim().match(/^([A-Za-z]+) (\d{1,2}), (\d{4})$/);
  if (!match) return null;
  const months = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
  const month = months[String(match[1]).toLowerCase()];
  if (month == null) return null;
  const year = Number(match[3]);
  const day = Number(match[2]);
  const probe = new Date(Date.UTC(year, month, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month || probe.getUTCDate() !== day) return null;
  return new Date(Date.UTC(year, month, day, 23, 59, 59, 999)).toISOString();
}

function isPriceEvidenceStale(evidence, now = Date.now()) {
  if (!evidence || !evidence.expiresAt) return false;
  const expires = Date.parse(evidence.expiresAt);
  return !Number.isFinite(expires) || expires <= timeMs(now);
}

function refreshEvidenceState(evidence, now = Date.now()) {
  if (!evidence || typeof evidence !== 'object') return evidence;
  const stale = isPriceEvidenceStale(evidence, now);
  return { ...evidence, stale, status: stale ? 'stale' : (evidence.status === 'stale' ? 'fresh' : evidence.status || 'fresh') };
}

function markEvidenceAttempt(model, evidence, outcome = 'success', error = null, now = Date.now()) {
  const nowMs = timeMs(now);
  const attemptedAt = Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : new Date().toISOString();
  const base = evidence && typeof evidence === 'object' ? refreshEvidenceState(evidence, nowMs) : null;
  return {
    ...(base || {}),
    lastAttemptAt: attemptedAt,
    lastAttemptStatus: outcome,
    ...(outcome === 'success' ? {} : { lastError: error ? String(error).slice(0, 300) : 'unknown error' }),
  };
}

function fetchDoc(host, path, timeoutMs = 20000, tries = 2, accept = 'text/html,*/*', extraHeaders = {}) {
  const attempt = (n) => new Promise((resolve) => {
    const req = https.request(
      { hostname: host, path: encodeURI(path), method: 'GET', timeout: timeoutMs,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: accept, ...extraHeaders } },
      (res) => {
        if (res.statusCode !== 200) { res.resume(); return resolve(null); }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => (n < tries ? attempt(n + 1).then(resolve) : resolve(null)));
    req.end();
  });
  return attempt(1);
}

// 带状态码版本：404/网络失败可区分（404 → 确定无此页可负缓存；网络失败 → 下次重试）
function fetchDocStatus(host, path, timeoutMs = 15000) {
  const attempt = (n) => new Promise((resolve) => {
    const req = https.request(
      { hostname: host, path: encodeURI(path), method: 'GET', timeout: timeoutMs,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: 'text/html,*/*' } },
      (res) => {
        if (res.statusCode !== 200) { res.resume(); return resolve({ status: res.statusCode, html: null }); }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: 200, html: Buffer.concat(chunks).toString('utf-8') }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => (n < 2 ? attempt(n + 1).then(resolve) : resolve({ status: 0, html: null })));
    req.end();
  });
  return attempt(1);
}

function articleText(html) {
  const main = html.match(/<article[\s\S]*?<\/article>/) || [html];
  return main[0]
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<\/t[dh]>/g, '\t')
    .replace(/<\/(tr|p|h[1-6]|li|div)>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

// 展示名 / 模型 ID 统一归一化键：小写、去掉全部非字母数字
const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function parseApiDate(value) {
  if (value == null || value === '') return null;
  let date;
  if (typeof value === 'number') {
    const ts = value < 1e12 ? value * 1000 : value;
    date = new Date(ts);
  } else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)) {
    date = new Date(value.length === 10 ? value + 'T00:00:00.000Z' : value);
  } else {
    return null;
  }
  return Number.isFinite(date.getTime()) && date.getTime() <= Date.now() ? date.toISOString().slice(0, 10) : null;
}

function apiReleaseMeta(provider, docs, row, basis = 'supplier_directory_created') {
  const date = parseApiDate(row?.created ?? row?.publish_time);
  if (!date) return null;
  let sourceURL = docs.url || provider.baseURL || null;
  if (docs.path && sourceURL) {
    try { sourceURL = new URL(docs.path.replace(/^\/+/, ''), sourceURL.endsWith('/') ? sourceURL : sourceURL + '/').href; } catch (_) {}
  }
  return makeReleaseMeta({ date, basis, sourceURL, status: 'verified', precision: 'day' });
}

function ownModelsApi(provider, docs) {
  return !docs.from || docs.from === 'self' || docs.from === provider.name;
}

// ================= 适配器 1：b.ai Docusaurus 文档站 =================

// 标准价格表：展示名 → { priceIn, priceOut }
function parsePricingTable(html) {
  const out = new Map();
  for (const tr of html.match(/<tr>[\s\S]*?<\/tr>/g) || []) {
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, '').trim());
    if (cells.length < 5 || !cells[0] || cells[0] === 'Model') continue;
    const num = (raw) => {
      if (raw == null) return null;
      const idle = raw.match(/Idle\s+([\d.]+)/i); // 分时段价取闲时
      const v = idle ? Number(idle[1]) : Number(raw.replace(/[^0-9.]/g, ''));
      return isFinite(v) ? v : null;
    };
    const pin = num(cells[1]), pout = num(cells[4]);
    if (pin == null && pout == null) continue;
    out.set(normKey(cells[0]), { priceIn: pin, priceOut: pout, displayName: cells[0] });
  }
  return out;
}

// 促销卡片：{ free: [名...], discount: [{name, pct}] }
function parsePromos(html) {
  const free = [], discounts = [];
  for (const sec of html.match(/<section class="[^"]*card_[^"]*">[\s\S]*?<\/section>/g) || []) {
    const classes = (sec.match(/<section class="([^"]*)"/) || [])[1] || '';
    const title = (sec.match(/<h3[^>]*>([^<]+)<\/h3>/) || [])[1]?.trim();
    const detail = (sec.match(/class="detail_[^"]*"[^>]*>([^<]+)</) || [])[1]?.trim() || '';
    if (!title) continue;
    // 类名含 free_ 即免费促销卡（不能加 \b：card_free_xxx 中 _f 之间没有词边界）
    if (/free_/.test(classes)) free.push(title);
    else if (/discount_/.test(classes)) {
      const pct = Number((detail.match(/(\d+(?:\.\d+)?)\s*%/i) || [])[1]);
      if (isFinite(pct) && pct > 0 && pct < 100) discounts.push({ name: title, pct });
    }
  }
  return { free, discounts };
}

// 模型详情页发布日期：'released/announced/launched ... on August 26, 2026'
function parseReleaseDate(html) {
  const text = articleText(html).replace(/\s+/g, ' ');
  const m = text.match(
    /(?:released|announced|launched|made available|generally available|unveiled)[^.]{0,100}?on\s+([A-Z][a-z]+ \d{1,2}, \d{4})/i
  );
  if (!m) return null;
  const t = Date.parse(m[1]);
  return isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

async function syncBaidocs(provider, docs, r, log, fetchDocFn) {
  const getDoc = fetchDocFn || fetchDoc;
  const host = String(docs.url || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const [priceHtml, promoHtml] = await Promise.all([
    getDoc(host, '/llmservice/pricing-and-usage/'),
    getDoc(host, '/llmservice/promotions-and-pricing-notices/'),
  ]);
  if (!priceHtml && !promoHtml) { r.err = '文档站不可达'; return r; }

  const stdPrices = priceHtml ? parsePricingTable(priceHtml) : new Map();
  const promos = promoHtml ? parsePromos(promoHtml) : { free: [], discounts: [] };
  const freeSet = new Map(promos.free.map((n) => [normKey(n), n]));
  const discountMap = new Map(promos.discounts.map((d) => [normKey(d.name), d]));
  const promoSlugs = new Map(promos.free.concat(promos.discounts.map((d) => d.name)).map((name) => {
    const slug = normKey(name).replace(/([a-z])(\d)/g, '$1-$2').replace(/(\d)([a-z])/g, '$1-$2'); // GLM-5.3-Flash → glm-5-3-flash
    return [normKey(name), `/llmservice/models/${slug}/`];
  }));

  const detailPaths = new Map(); // normKey(modelId) → 详情页 path
  for (const name of [...promos.free, ...promos.discounts.map((d) => d.name)]) {
    if (name) detailPaths.set(normKey(name), promoSlugs.get(normKey(name)) || null);
  }
  if (promoHtml) {
    for (const m of promoHtml.match(/href="(\/llmservice\/models\/[^"#]+)"/g) || []) {
      const path = m.match(/href="([^"]+)"/)[1];
      detailPaths.set(normKey(path.split('/').filter(Boolean).pop()), path);
    }
  }
  if (priceHtml) {
    // 从任意详情页侧栏收集全部模型 slug（定价页只链一个模型，促销页只有促销模型）
    const sideHtml = await fetchDoc(host, '/llmservice/models/gpt-5-6-sol/');
    if (sideHtml) {
      for (const m of sideHtml.match(/href="\/llmservice\/models\/[^"#]+"/g) || []) {
        const path = m.match(/href="([^"]+)"/)[1];
        detailPaths.set(normKey(path.split('/').filter(Boolean).pop()), path);
      }
    }
  }

  applyPrices(provider.models || [], r, (m) => {
    const key = normKey(m.id);
    const std = stdPrices.get(key);
    const freeName = freeSet.get(key);
    const disc = discountMap.get(key);
    if (freeName) return { free: true, text: '限时免费（API 0 Credits）' };
    if (disc) return { discount: disc.pct, text: `限时折扣 ${disc.pct}%`, std };
    if (std && (std.priceIn != null || std.priceOut != null)) return { std };
    return { none: true };
  });

  // 发布日期：只抓还没有 releasedAt 且未负缓存的模型详情页
  const models = provider.models || [];
  const needDate = models.filter((m) => !m.releasedAt && !m.relChecked);
  if (needDate.length) {
    const targets = needDate.map((m) => {
      let path = detailPaths.get(normKey(m.id)) || null;
      if (!path) path = `/llmservice/models/${String(m.id).toLowerCase().replace(/[._]/g, '-')}/`;
      return { m, path };
    });
    await Promise.all(Array.from({ length: Math.min(6, targets.length) }, async () => {
      while (targets.length) {
        const t = targets.shift();
        const { status, html } = await fetchDocStatus(host, t.path);
        if (status === 0) continue; // 网络失败：下次同步重试
        t.m.relChecked = true;      // 页面存在或确认 404：都不再爬
        if (!html) continue;
        const d = parseReleaseDate(html);
        if (d) {
          const meta = makeReleaseMeta({ date: d, basis: 'supplier_publish_time',
            sourceURL: `https://${host}${t.path}`, status: 'verified', precision: 'day' });
          if (applyReleaseMeta(t.m, meta)) r.dated++;
        }
      }
    }));
  }
  return r;
}

// ================= 适配器 2：one-api 系 /api/pricing JSON =================
// ratio 语义：quota_type=0 按 token 计费，USD/1M = model_ratio * 2；quota_type=1 按次，model_price = USD/次
// is_free_tier=true 限时免费（free_base_model 指向收费版）；timed_pricing.windows 分时段倍率；created 仅作为价格源字段，不视为上架时间

async function syncOneapi(provider, docs, r, log, fetchDocFn) {
  const getDoc = fetchDocFn || fetchDoc;
  const host = String(docs.url || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const path = docs.path || '/api/pricing';
  const raw = await getDoc(host, path, 20000, 2, 'application/json');
  if (!raw) { r.err = `${host}${path} 不可达`; return r; }
  let j;
  try { j = JSON.parse(raw); } catch { r.err = 'pricing JSON 解析失败'; return r; }
  const rows = j.data || j.pricing || (Array.isArray(j) ? j : []);
  if (!rows.length) { r.err = 'pricing 无数据'; return r; }

  const byKey = new Map();
  for (const row of rows) {
    if (!row?.model_name) continue;
    byKey.set(normKey(row.model_name), row);
    // 裸名键：免费变体 /xx-free 指回基础模型，让 bai 也能按裸名命中
    const base = String(row.free_base_model || '').split('/').pop();
    if (base && !byKey.has(normKey(base))) byKey.set(normKey(base), row);
  }

  applyPrices(provider.models || [], r, (m) => {
    // 配置 ID 可能带供应商前缀（google/xxx），先全名命中再取末段
    const row = byKey.get(normKey(m.id)) || byKey.get(normKey(String(m.id).split('/').pop()));
    if (!row) return { none: true, keepAuto: true };
    if (row.is_free_tier || (row.quota_type === 1 && !row.model_price) || (row.quota_type === 0 && !row.model_ratio && !row.completion_ratio)) {
      return { free: true, text: '限时免费（free tier）' };
    }
    let pin = null, pout = null;
    if (row.quota_type === 1) {
      pin = Number((row.model_price || 0).toFixed(6)); pout = 0; // 按次计费：输入=单价，输出 0（展示口径）
    } else {
      pin = isFinite(row.model_ratio) ? Number((row.model_ratio * 2).toFixed(6)) : null;
      pout = isFinite(row.model_ratio) && isFinite(row.completion_ratio) ? Number((row.model_ratio * 2 * row.completion_ratio).toFixed(6)) : null;
    }
    if (pin == null && pout == null) return { none: true, keepAuto: true };
    return { std: { priceIn: pin, priceOut: pout }, prefix: String(m.id).includes('/') ? String(m.id).split('/')[0] + '/' : '' };
  });

  // one-api 的 created 语义未被供应商明确定义为上架时间，不写入发布日期。
  return r;
}

// ================= 适配器 3：Markdown 价格表（Mintlify .md 源等） =================
// 支持：| Model | Input | ... | Output | 表格；$N.NN / ¥N / N元；~~$0.15~~ $0.075 划线原价→折扣；
// Free 单元格 → 免费；可选 docs.prefix 配置 ID 前缀映射（如 zai 渠道文档叫 GLM-5.2，配置 ID glm-5.2）

function parseMdPriceCell(cell) {
  const c = String(cell || '').replace(/\\/g, '').trim(); // 剥 markdown 转义（\$0.15）
  if (/^(free|免费)$/i.test(c)) return { free: true };
  // 划线折扣：~~$0.15~~ $0.075 → 现价 0.075，折扣 50%
  const strike = c.match(/~~\s*(?:\$|¥|￥)?\s*([\d.]+)\s*~~\s*(?:\$|¥|￥)?\s*([\d.]+)/i);
  if (strike) {
    const was = Number(strike[1]), now = Number(strike[2]);
    const pct = was > 0 && now < was ? Math.round(now / was * 100) : null;
    return { price: now, discount: pct };
  }
  const num = c.match(/(?:\$|¥|￥)\s*([\d.]+)|([\d.]+)\s*元/i);
  if (!num) return null;
  let v = Number(num[1] ?? num[2]);
  if (!isFinite(v)) return null;
  if (num[2] != null || /[¥￥]/.test(c)) v = Number((v / 7.2).toFixed(6)); // 人民币 → USD（近似）
  return { price: v };
}

async function syncMarkdown(provider, docs, r, log, fetchDocFn) {
  const getDoc = fetchDocFn || fetchDoc;
  const url = String(docs.url || '');
  const u = new URL(url);
  const raw = await getDoc(u.hostname, u.pathname + u.search, 25000, 2, 'text/plain,text/markdown,*/*');
  if (!raw) { r.err = `${url} 不可达`; return r; }
  const md = raw;
  const prefix = docs.prefix || ''; // 配置模型 ID 的渠道前缀（如 'zai' 时文档名 glm-5.2 ↔ 配置 zai/glm-5.2 或裸 glm-5.2）

  const rows = new Map(); // normKey(文档模型名) → {priceIn, priceOut, discount}
  for (const table of md.match(/\|[^|\n]+\|[^|\n]*\|[\s\S]*?(?:\n\n|\n#|$)/g) || []) {
    const lines = table.split('\n').filter((l) => l.trim().startsWith('|'));
    if (lines.length < 3) continue;
    const cellsOf = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim());
    const header = cellsOf(lines[0]).map((s) => s.toLowerCase());
    const mi = header.findIndex((h) => /^(model|模型|名称)$/.test(h));
    if (mi < 0) continue;
    const inI = header.findIndex((h) => /input|输入/.test(h) && !/cache|缓存/.test(h));
    const outI = header.findIndex((h) => /output|输出/.test(h));
    for (const line of lines.slice(2)) {
      const cells = cellsOf(line);
      const name = (cells[mi] || '').replace(/\*\*/g, '').trim();
      if (!name || /^:?-+:?$/.test(name)) continue;
      const inP = inI >= 0 ? parseMdPriceCell(cells[inI]) : null;
      const outP = outI >= 0 ? parseMdPriceCell(cells[outI]) : null;
      if (!inP && !outP) continue;
      rows.set(normKey(name), { name, inP, outP });
    }
  }
  if (!rows.size) { r.err = 'Markdown 中未解析到价格表'; return r; }

  applyPrices(provider.models || [], r, (m) => {
    const plain = String(m.id).includes('/') ? String(m.id).split('/').pop() : String(m.id);
    const row = rows.get(normKey(m.id)) || rows.get(normKey(plain));
    if (!row) return { none: true, keepAuto: true };
    if (row.inP?.free && row.outP?.free) return { free: true, text: '免费（官方价格表）' };
    const pin = row.inP?.price, pout = row.outP?.price ?? row.inP?.price;
    if (pin == null && pout == null) return { none: true, keepAuto: true };
    // markdown 划线价（~~$0.15~~ $0.075）里的 price 已是折后价：std 直传折后价，
    // discount 仅取促销标记语义（传 'list' 表示 price 为标价、需按 pct 打折的场景不适用此处）
    const discount = row.inP?.discount ?? null;
    if (discount != null) return { promoPrice: { priceIn: pin, priceOut: pout }, discount, text: `限时折扣 ${100 - discount}%` };
    return { std: { priceIn: pin, priceOut: pout } };
  });
  return r;
}

// ================= 适配器 4：上游 /models 报价（zenmux/sensenova 等官方 API 自带价格） =================
// 两种价格形态：
//   zenmux:  pricings.{prompt,completion}:[{value,unit:'perMTokens',currency:'USD'}] + publish_time(ISO)
//   sensenova: pricing.{prompt,completion}:"0"（字符串）+ created(Unix 秒)
// 免费/套餐内：输入输出均报 0 → promoFree + free；带 docs.from 时从其他渠道复用 baseURL/apiKey（跨源补价）

async function syncModelsApi(provider, docs, r, log, fetchDocFn) {
  const getDoc = fetchDocFn || fetchDoc;
  const u = new URL(docs.url);
  const path = u.pathname.replace(/\/+$/, '') + '/models';
  const headers = { Accept: 'application/json' };
  if (docs.apiKey) headers.Authorization = 'Bearer ' + docs.apiKey;
  const raw = await getDoc(u.hostname, path, 20000, 2, headers.Accept, headers);
  if (!raw) { r.err = `${docs.url}/models 不可达`; return r; }
  let j;
  try { j = JSON.parse(raw); } catch { r.err = 'models JSON 解析失败'; return r; }
  const arr = j.data || j.models || [];
  if (!Array.isArray(arr) || !arr.length) { r.err = 'models 无数据'; return r; }

  const byKey = new Map();
  for (const row of arr) {
    if (!row?.id) continue;
    byKey.set(normKey(row.id), row);
    const last = String(row.id).split('/').pop();
    if (last && !byKey.has(normKey(last))) byKey.set(normKey(last), row);
  }

  const dateOf = (row) => {
    if (!ownModelsApi(provider, docs)) return null;
    // publish_time 是供应商详情页口径；created 仅 OpenRouter 的官方目录语义已确认。
    const basis = provider.name === 'openrouter' && row.created != null
      ? 'supplier_directory_created'
      : 'supplier_publish_time';
    const raw = basis === 'supplier_directory_created' ? row.created : row.publish_time;
    return apiReleaseMeta(provider, docs, { ...row, created: raw }, basis);
  };

  applyPrices(provider.models || [], r, (m) => {
    const row = byKey.get(normKey(m.id)) || byKey.get(normKey(String(m.id).split('/').pop()));
    if (!row) return { none: true, keepAuto: true };
    // docs.from 只能借用目录/元数据能力；严禁把别家报价或 0 价写成目标渠道的正式价格/免费。
    if (isCrossChannelDocs(provider, docs)) return { none: true, keepAuto: true };
    const P = row.pricings || row.pricing;
    let pin = null, pout = null;
    if (P) {
      pin = Array.isArray(P.prompt) ? Number(P.prompt?.[0]?.value) : Number(P.prompt);
      pout = Array.isArray(P.completion) ? Number(P.completion?.[0]?.value) : Number(P.completion);
      // OpenRouter 风格：per-token 字符串报价 → 折算 $/百万 token
      if (!Array.isArray(P.prompt) && typeof P.prompt === 'string') pin = +((Number(P.prompt) * 1e6).toFixed(6));
      if (!Array.isArray(P.completion) && typeof P.completion === 'string') pout = +((Number(P.completion) * 1e6).toFixed(6));
      if (!isFinite(pin)) pin = null;
      if (!isFinite(pout)) pout = null;
    }
    const releaseMeta = dateOf(row);
    if (pin === 0 && pout === 0) {
      // 全 0 但按次费项（request/image/audio）> 0 → 非 token 计费，不误标免费
      const perCall = ['request', 'image', 'image_input', 'image_output', 'audio_input', 'audio_output']
        .some((k) => { const v = Array.isArray(P?.[k]) ? P[k]?.[0]?.value : P?.[k]; return Number(v) > 0; });
      if (perCall) return { none: true, keepAuto: true, releaseMeta };
      return { free: true, text: '上游报价 0（免费/套餐内）', releaseMeta };
    }
    if (pin == null && pout == null) return { none: true, keepAuto: true, releaseMeta };
    if (docs.noPrices) {
      // noPrices 渠道（如 HF credits 模式）：不落 token 价，只补已确认的发布日期
      return { none: true, keepAuto: true, releaseMeta };
    }
    // modelsapi 报价 = 上游 API 实时口径（zenmux 转售价 / sensenova 套餐价 / openrouter 官方 API 价），
    // 来源标 upstream；借用其他渠道的 API（docs.from 指向别家，如 dots←zenmux）则标 upstream-estimate（非该渠道官方）
    const crossChannel = docs.from && docs.from !== 'self' && docs.from !== provider.name;
    return { std: { priceIn: pin, priceOut: pout, releaseMeta }, text: '上游 API 报价', source: crossChannel ? 'upstream-estimate' : 'upstream' };
  });
  return r;
}

// ================= 适配器 5：HTML 定价页（Google ai.google.dev 每模型一节） =================
// 页面结构：h2=模型名 → h3 Standard/Batch/Flex/Priority 分 tier，Standard 表内
// "Input price" / "Output price..." 行取首个 $ 数值（Google 限时价排在前，如 $0.75 through December 31, 2026）
// 限时文案写入 promoText，价格 source:'doc'，促销撤销后下次同步自动更新

async function syncHtmlTable(provider, docs, r, log, fetchDocFn) {
  const getDoc = fetchDocFn || fetchDoc;
  const u = new URL(docs.url);
  const html = await getDoc(u.hostname, u.pathname + (u.search || ''), 30000, 2);
  if (!html) { r.err = `${docs.url} 不可达`; return r; }
  const rows = new Map();
  for (const sec of html.split(/<h2[^>]*>/).slice(1)) {
    const name = (sec.match(/^([^<]+)<\/h2>/) || [])[1]?.trim();
    if (!name) continue;
    const std = sec.match(/<h3[^>]*>Standard<\/h3>([\s\S]*?)(?:<h3|$)/);
    if (!std) continue;
    const trs = [...std[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((t) => t[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    const inRow = trs.find((t) => /^Input price/.test(t));
    const outRow = trs.find((t) => /^Output price/.test(t));
    const first$ = (s) => { const m = (s || '').match(/\$([\d.]+)/); return m ? Number(m[1]) : null; };
    const pin = first$(inRow), pout = first$(outRow);
    if (pin == null && pout == null) continue;
    const promoEnd = ((inRow || '') + ' ' + (outRow || '')).match(/through\s+([A-Z][a-z]+ \d{1,2}, \d{4})/i);
    rows.set(normKey(name), { name, priceIn: pin, priceOut: pout, promoEnd: promoEnd ? promoEnd[1] : null });
  }
  if (!rows.size) { r.err = '未解析到模型价格节'; return r; }

  applyPrices(provider.models || [], r, (m) => {
    const row = rows.get(normKey(m.id)) || rows.get(normKey(String(m.id).split('/').pop()));
    if (!row) return { none: true, keepAuto: true };
    // 官方限时价（如 "through December 31, 2026"）：走促销标记（priceSource=promo），
    // 供活动中心聚合展示；促销撤销后下次同步自动恢复标准价并记录结束时间。
    if (row.promoEnd) {
      return {
        promoPrice: { priceIn: row.priceIn, priceOut: row.priceOut },
        text: `官方限时价（至 ${row.promoEnd}）`,
        promoEndAt: parsePromoEndDate(row.promoEnd),
      };
    }
    return { std: { priceIn: row.priceIn, priceOut: row.priceOut } };
  });
  return r;
}

// ================= 适配器 6：硅基流动官网价格页（Next.js flight 数据） =================
// www.siliconflow.cn/pricing 的 RSC chunk：169 个规格对象（\"price\":\"N\",\"specification\":\"prompt|completion\"）
// + 91 张模型卡（\"modelName\":\"owner/id\"）。价格 CNY/M tokens，docs.fx 汇率折 USD（默认 7.2）。
// 全 0 价对 = 免费模型（页面 free-text-model.online 标记 36 处）。Pro/ 前缀卡是同模型高价位变体。

async function syncSiliconflow(provider, docs, r, log, fetchDocFn) {
  const getDoc = fetchDocFn || fetchDoc;
  const u = new URL(docs.url);
  const html = await getDoc(u.hostname, u.pathname + (u.search || ''), 30000, 2);
  if (!html) { r.err = `${docs.url} 不可达`; return r; }
  const chunks = [...html.matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g)].map((m) => m[1]).join('');
  if (!chunks) { r.err = '未找到 flight 数据'; return r; }
  const P = String.fromCharCode(92) + '"'; // chunk 里的转义引号序列 \"

  // 1) 顺序扫全部规格对象（value + prompt/completion），纯字符串探测避正则转义坑
  const specs = [];
  let idx = 0;
  const head = '{' + P + 'price' + P + ':' + P;
  while (true) {
    const i = chunks.indexOf(head, idx);
    if (i < 0) break;
    const seg = chunks.slice(i + head.length, i + head.length + 120);
    const vm = seg.match(/^([0-9.]+)/);
    if (vm) {
      const after = seg.slice(vm[1].length);
      const p = after.indexOf('prompt'), c = after.indexOf('completion');
      if (p >= 0 && (c < 0 || p < c)) specs.push({ value: Number(vm[1]), kind: 'prompt', index: i });
      else if (c >= 0) specs.push({ value: Number(vm[1]), kind: 'completion', index: i });
    }
    idx = i + head.length;
  }

  // 2) 模型卡位置（"modelName":"owner/id"）
  const key = 'modelName' + P + ':' + P;
  const models = [];
  idx = 0;
  while (true) {
    const i = chunks.indexOf(key, idx);
    if (i < 0) break;
    const seg = chunks.slice(i + key.length, i + key.length + 120);
    const m = seg.match(/^([A-Za-z0-9._/-]+)/);
    if (m) models.push({ id: m[1], index: i });
    idx = i + key.length;
  }

  // 3) 卡内配对（模型卡 2250±300 字节，价格对在卡内）
  const fx = Number(docs.fx) || 7.2;
  const byKey = new Map();
  for (const mo of models) {
    if (byKey.has(mo.id)) continue;
    const next = models.find((x) => x.index > mo.index);
    const end = next ? next.index : chunks.length;
    const local = specs.filter((s) => s.index >= mo.index && s.index < Math.min(end, mo.index + 2600));
    const pin = local.find((s) => s.kind === 'prompt')?.value;
    const pout = local.find((s) => s.kind === 'completion')?.value;
    if (pin == null && pout == null) continue;
    const free = pin === 0 && pout === 0;
    byKey.set(mo.id, {
      priceIn: free ? 0 : (pin != null ? Number((pin / fx).toFixed(6)) : null),
      priceOut: free ? 0 : (pout != null ? Number((pout / fx).toFixed(6)) : null),
      free,
    });
  }
  if (!byKey.size) { r.err = 'flight 中未配对出模型价格'; return r; }

  applyPrices(provider.models || [], r, (m) => {
    const row = byKey.get(m.id) || byKey.get(String(m.id).split('/').pop());
    if (!row) return { none: true, keepAuto: true };
    if (row.free) return { free: true, text: '免费模型（硅基流动）' };
    return { std: { priceIn: row.priceIn, priceOut: row.priceOut }, text: '官方价 CNY/' + fx + ' 折 USD' };
  });
  return r;
}

// ================= 适配器 7：CNY 价格快照（BigModel / Bailian 等 Vue SPA 官网） =================
// 价格快照由 playwright 定期抓取官网落盘：lib/bigmodel-pricing.json / lib/bailian-pricing.json
// （人民币 元/百万 tokens → 按 docs.fx 折 USD）；限时免费=0 价；闲时/忙时取闲时

async function syncCnySnapshot(provider, docs, r, log) {
  const snapFile = docs.file || 'bigmodel-pricing.json';
  // 白名单校验：仅允许 lib/ 下预置的快照文件，杜绝路径穿越
  const ALLOWED_SNAPSHOTS = new Set(['bigmodel-pricing.json', 'bailian-pricing.json', 'agnes-pricing.json']);
  if (!ALLOWED_SNAPSHOTS.has(snapFile)) { r.err = `不允许的快照文件: ${snapFile}（仅支持 ${[...ALLOWED_SNAPSHOTS].join(', ')}）`; return r; }
  const snapPath = path.join(__dirname, snapFile);
  const vendor = docs.vendor || 'BigModel';
  let snap;
  try { snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8')); }
  catch (e) { r.err = vendor + ' 快照读取失败: ' + e.message; return r; }
  const fx = Number(docs.fx) || snap.fx || 7.2;
  const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const byKey = new Map();
  for (const [name, v] of Object.entries(snap.models || {})) {
    byKey.set(normKey(name), { ...v, name });
    byKey.set(normKey(name).replace(/^glm/, ''), { ...v, name }); // 兼容无 glm 前缀写法
  }
  applyPrices(provider.models || [], r, (m) => {
    const key = normKey(m.id);
    const v = byKey.get(key) || byKey.get(normKey(String(m.id).split('/').pop()));
    if (!v) return { none: true, keepAuto: true };
    if (v.free) return { free: true, text: '免费（' + vendor + ' 官方）' };
    const sym = fx === 1 ? '$' : '¥'; // fx=1 表示快照已是美元
    return {
      std: { priceIn: Number((v.priceIn / fx).toFixed(6)), priceOut: Number((v.priceOut / fx).toFixed(6)) },
      text: vendor + ' 官方价（' + sym + v.priceIn + '/' + v.priceOut + '）',
    };
  });
  return r;
}

// ================= 公共：把解析结果应用进 provider.models =================
// fn(m) 返回：{ free, text } | { discount, std, text }（std=原价，会乘折扣）| { promoPrice, text }（已是折后价）| { std } | { none, keepAuto? }
// 促销生命周期：开始写 promoSince，已知截止写 promoEndAt，恢复标准价写 promoEndedAt 并清空进行中标记。
function applyPrices(models, r, fn, evidence = r.priceEvidence) {
  const syncAt = (evidence && evidence.fetchedAt) || (r && r.priceEvidence && r.priceEvidence.fetchedAt) || new Date().toISOString();
  for (const m of models) {
    const res = sanitizePriceResult(fn(m), r);
    if (evidence) {
      const observed = res.free || res.promoPrice || res.discount != null || res.std;
      m.priceEvidence = markEvidenceAttempt(m.priceEvidence, evidence, observed ? 'success' : 'no-match', null, evidence.fetchedAt);
      if (observed) {
        m.priceEvidence = {
          ...refreshEvidenceState(evidence, evidence.fetchedAt),
          lastAttemptStatus: 'success',
          lastError: undefined,
        };
      }
    }
    // hadPromo 含 priceSource='promo' 与 promoText：官方限时价（无折扣百分比）也算促销，
    // 保证其恢复标准价时能记录结束时间（promoEndedAt）。
    const hadPromo = !!(m.promoFree || m.promoDiscount || m.priceSource === 'promo' || m.promoText);
    const applyPromoLifecycle = (withEnd) => {
      if (!m.promoSince) m.promoSince = syncAt;
      if (withEnd) m.promoEndAt = withEnd;
      else if (withEnd === null) delete m.promoEndAt;
      // withEnd === undefined：数据源未提供结束时间，保留已有 promoEndAt
    };
    if (res.free) {
      m.promoFree = true; m.promoText = res.text || '限时免费';
      delete m.promoDiscount;
      m.priceIn = 0; m.priceOut = 0; m.priceSource = 'promo';
      applyPromoLifecycle(res.promoEndAt);
      if (applyReleaseMeta(m, res.releaseMeta)) r.dated++;
      r.free++;
    } else if (res.promoPrice) {
      // 折后价直写（markdown 划线价 / 官方限时价场景）
      delete m.promoFree;
      if (res.discount != null) m.promoDiscount = res.discount;
      else delete m.promoDiscount;
      m.promoText = res.text || '限时优惠';
      if (res.promoPrice.priceIn != null) m.priceIn = res.promoPrice.priceIn;
      if (res.promoPrice.priceOut != null) m.priceOut = res.promoPrice.priceOut;
      m.priceSource = 'promo';
      applyPromoLifecycle(res.promoEndAt);
      r.discount++;
    } else if (res.discount != null) {
      delete m.promoFree;
      m.promoDiscount = res.discount; m.promoText = res.text || `限时折扣 ${res.discount}`;
      if (res.std) {
        // 折扣价 = 标准价 × pct%（std 传的是原价，这里统一打折）
        if (res.std.priceIn != null) m.priceIn = Number((res.std.priceIn * res.discount / 100).toFixed(6));
        if (res.std.priceOut != null) m.priceOut = Number((res.std.priceOut * res.discount / 100).toFixed(6));
      }
      m.priceSource = 'promo';
      applyPromoLifecycle(res.promoEndAt);
      r.discount++;
    } else if (res.std && (res.std.priceIn != null || res.std.priceOut != null)) {
      // 标准价恢复 / 促销撤销：保留活动历史（promoSince/promoEndedAt），清空进行中标记。
      if (hadPromo) {
        if (!m.promoEndedAt) m.promoEndedAt = syncAt;
      } else {
        // 从未促销过的模型不保留历史字段，避免配置膨胀。
        delete m.promoSince;
        delete m.promoEndedAt;
      }
      delete m.promoFree; delete m.promoDiscount; delete m.promoEndAt;
      if (res.text) m.promoText = res.text; else delete m.promoText;
      m.priceSource = res.source || 'doc'; // 来源标签始终刷新（值未变也要纠正标签）
      if (hadPromo || m.priceIn !== res.std.priceIn || m.priceOut !== res.std.priceOut) {
        if (res.std.priceIn != null) m.priceIn = res.std.priceIn;
        if (res.std.priceOut != null) m.priceOut = res.std.priceOut;
        r.priced++;
      }
      if (applyReleaseMeta(m, res.std.releaseMeta)) r.dated++;
    } else if (res.none) {
      if (applyReleaseMeta(m, res.releaseMeta)) r.dated++;
      // 无匹配只表示本次抓取未确认该模型；保留完整 last-known-good，等待显式迁移/人工治理。
    }
  }
}

// ================= 适配器 8：TokenRouter 官方价格 API =================
// tokenrouter-backend-api /api/pricing（公开，无需鉴权）：one-api 系 ratio 计费，
// 官网口径 $/M tokens = model_ratio × 2（group_ratio default=1），输出 × completion_ratio；
// quota_type=1 / model_price>0 为按次计费（视频/生图类，$每秒或每张）；candidates_pricing 为按次附加费项
async function syncTokenrouterPricing(provider, docs, r, log, fetchDocFn) {
  const getDoc = fetchDocFn || fetchDoc;
  const raw = await getDoc('tokenrouter-backend-api.tokenrouter.com', '/backend-api/api/pricing?sort_type=5', 20000, 2, 'application/json');
  if (!raw) { r.err = 'tokenrouter pricing API 不可达'; return r; }
  let j;
  try { j = JSON.parse(raw); } catch { r.err = 'pricing JSON 解析失败'; return r; }
  const arr = j.data || [];
  if (!Array.isArray(arr) || !arr.length) { r.err = 'pricing 无数据'; return r; }
  const candidates = j.candidates_pricing || {};
  const byKey = new Map();
  for (const row of arr) {
    if (!row?.model_name) continue;
    byKey.set(normKey(row.model_name), row);
    const last = String(row.model_name).split('/').pop();
    if (last && !byKey.has(normKey(last))) byKey.set(normKey(last), row);
  }
  const perCallTag = (m, text) => {
    m.tags = [...new Set([...(m.tags || []).filter((t) => !/官方价表/.test(t)), text])];
  };
  applyPrices(provider.models || [], r, (m) => {
    const row = byKey.get(normKey(m.id)) || byKey.get(normKey(String(m.id).split('/').pop()));
    if (!row) return { none: true, keepAuto: true };
    const cand = candidates[m.id] || candidates[row.model_name];
    if (row.quota_type === 1 || Number(row.model_price) > 0) {
      perCallTag(m, `按次计费 $${row.model_price}/次或每秒（官方价表）`);
      return { none: true, keepAuto: true };
    }
    if (cand) {
      const unit = Object.keys(cand)[0] || 'perCall';
      perCallTag(m, `按${unit === 'image' ? '图' : unit === 'video' ? '视频' : unit}计费 $${cand[unit]}（官方价表）`);
      return { none: true, keepAuto: true };
    }
    const pin = Number(row.model_ratio) * 2;
    const pout = pin * Number(row.completion_ratio || 1);
    if (!isFinite(pin)) return { none: true, keepAuto: true };
    if (pin === 0 && pout === 0) return { free: true, text: '官方免费（价表 ratio=0）' };
    return { std: { priceIn: +pin.toFixed(6), priceOut: +pout.toFixed(6) }, source: 'upstream', text: '官方价格 API' };
  });
  return r;
}

// ================= 适配器 9：HuggingFace Router 官方 API =================
// router.huggingface.co/v1/models（公开）：每模型 providers[] 列各底层供应商实时价 pricing{input,output}（$/M tokens），
// 即 HF 官方公布的 Inference Providers 价格表；同一模型多供应商价不同，取在售（status=live）供应商最低正价
async function syncHfRouter(provider, docs, r, log, fetchDocFn) {
  const getDoc = fetchDocFn || fetchDoc;
  const raw = await getDoc('router.huggingface.co', '/v1/models', 30000, 2, 'application/json');
  if (!raw) { r.err = 'HF router models 不可达'; return r; }
  let j;
  try { j = JSON.parse(raw); } catch { r.err = 'HF router JSON 解析失败'; return r; }
  const arr = j.data || [];
  if (!Array.isArray(arr) || !arr.length) { r.err = 'HF router 无数据'; return r; }
  const byId = new Map();
  for (const row of arr) {
    if (!row?.id) continue;
    byId.set(normKey(row.id), row);
    const last = String(row.id).split('/').pop();
    if (last && !byId.has(normKey(last))) byId.set(normKey(last), row);
  }
  applyPrices(provider.models || [], r, (m) => {
    const row = byId.get(normKey(m.id));
    if (!row) return { none: true, keepAuto: true };
    const live = (row.providers || []).filter((pv) => pv && pv.status === 'live' && pv.pricing);
    if (!live.length) return { none: true, keepAuto: true };
    const positive = live.filter((pv) => Number(pv.pricing.input) > 0 || Number(pv.pricing.output) > 0);
    const pool = positive.length ? positive : live; // 全 0 = HF 免费 provider 档
    const best = pool.reduce((a, b) => (Number(b.pricing.input) < Number(a.pricing.input) ? b : a));
    const pin = +Number(best.pricing.input).toFixed(6);
    const pout = +Number(best.pricing.output).toFixed(6);
    if (pin === 0 && pout === 0) return { free: true, text: 'HF 官方免费档' };
    return { std: { priceIn: pin, priceOut: pout }, source: 'upstream', text: `官方价·${best.provider} 最低` };
  });
  return r;
}

// ================= 主入口 =================
async function syncProviderDocs(provider, log = () => {}, options = {}) {
  const r = { ok: false, priced: 0, free: 0, discount: 0, dated: 0, invalidPrices: 0 };
  const docs = provider.docs;
  if (!docs || (!docs.url && !['bigmodel-snapshot', 'bailian-snapshot', 'agnes-snapshot', 'tokenrouter-pricing', 'hf-router'].includes(docs.type))) { r.err = '未配置 docs'; return r; }
  if (!canWritePriceFromDocs(provider, docs)) {
    r.ok = true;
    r.metadataOnly = true;
    r.priceWritesBlocked = true;
    r.source = { channel: provider.name, borrowedFrom: docs.from, type: docs.type };
    log(`📄 数据源同步（${provider.name}）仅允许元数据：跨渠道 ${docs.from} 报价与免费状态已阻断`);
    return r;
  }
  r.priceEvidence = makePriceEvidence({
    source: docs.type,
    sourceUrl: docs.url || provider.baseURL || null,
    sourceChannel: provider.name,
    fetchedAt: options.now instanceof Date ? options.now : new Date(options.now || Date.now()),
    ttlMs: options.ttlMs,
  });
  try {
    const fetchDocFn = options.fetchDoc;
    if (docs.type === 'baidocs') await syncBaidocs(provider, docs, r, log, fetchDocFn);
    else if (docs.type === 'oneapi') await syncOneapi(provider, docs, r, log, fetchDocFn);
    else if (docs.type === 'markdown') await syncMarkdown(provider, docs, r, log, fetchDocFn);
    else if (docs.type === 'modelsapi') await syncModelsApi(provider, docs, r, log, fetchDocFn);
    else if (docs.type === 'htmltable') await syncHtmlTable(provider, docs, r, log, fetchDocFn);
    else if (docs.type === 'siliconflow') await syncSiliconflow(provider, docs, r, log, fetchDocFn);
    else if (docs.type === 'bigmodel-snapshot' || docs.type === 'bailian-snapshot') await syncCnySnapshot(provider, docs, r, log);
    else if (docs.type === 'agnes-snapshot') await syncCnySnapshot(provider, docs, r, log);
    else if (docs.type === 'tokenrouter-pricing') await syncTokenrouterPricing(provider, docs, r, log, fetchDocFn);
    else if (docs.type === 'hf-router') await syncHfRouter(provider, docs, r, log, fetchDocFn);
    else r.err = `未知 docs.type: ${docs.type}`;
  } catch (e) { r.err = e.message; }
  if (r.err) {
    const attemptedAt = new Date(r.priceEvidence.fetchedAt).getTime();
    for (const model of provider.models || []) {
      model.priceEvidence = markEvidenceAttempt(model.priceEvidence, r.priceEvidence, 'failed', r.err, attemptedAt);
    }
  }
  r.ok = !r.err;
  if (r.ok) log(`📄 数据源同步（${provider.name}/${docs.type}）: 免费 ${r.free} · 折扣 ${r.discount} · 定价 ${r.priced} · 补发布日期 ${r.dated}${r.invalidPrices ? ` · 忽略非法报价字段 ${r.invalidPrices}` : ''}`);
  else if (log) log(`📄 数据源同步失败（${provider.name}）: ${r.err}（保留 last-known-good）`);
  return r;
}

module.exports = {
  syncProviderDocs,
  parseReleaseDate,
  parsePromoEndDate,
  canWritePriceFromDocs,
  makePriceEvidence,
  isPriceEvidenceStale,
  refreshEvidenceState,
  markEvidenceAttempt,
  applyPrices,
  DEFAULT_PRICE_TTL_MS,
};
