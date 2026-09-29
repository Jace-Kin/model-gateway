'use strict';
const crypto = require('crypto');
const quota = require('./quota');

// ---- 令牌（网关子密钥）管理 ----
// 对标 one-api 的 token 体系：可发放多个 API Key，各自带名称/额度/过期时间/模型范围/RPM 限流。
// 主密钥 cfg.gateway.apiKey 永久有效且不受限（管理员身份）。

function genKey() {
  return 'sk-gw-' + crypto.randomBytes(16).toString('hex');
}

function genId() {
  return 'tk-' + crypto.randomBytes(6).toString('hex');
}

function listTokens(cfg) {
  return Array.isArray(cfg.tokens) ? cfg.tokens : [];
}

function findToken(cfg, key) {
  return listTokens(cfg).find((t) => t.key === key && t.enabled !== false) || null;
}

function upsertToken(cfg, body) {
  let t;
  if (body.id) {
    t = listTokens(cfg).find((x) => x.id === body.id);
    if (!t) return { error: '令牌不存在' };
    if (body.key && body.key !== t.key && listTokens(cfg).some((x) => x.key === body.key)) {
      return { error: '该密钥已存在' };
    }
  } else {
    t = { id: genId(), key: body.key || genKey(), createdAt: Date.now() };
    if (listTokens(cfg).some((x) => x.key === t.key)) return { error: '该密钥已存在' };
    cfg.tokens.push(t);
  }
  t.name = String(body.name || t.name || t.key.slice(0, 12)).trim();
  if (!t.name) return { error: '令牌名称不能为空' };
  t.enabled = body.enabled !== false;
  if (body.key) t.key = body.key;
  t.expiresAt = body.expiresAt || null;                 // ISO 日期字符串，null=永不过期
  if (t.expiresAt && !Number.isFinite(new Date(t.expiresAt).getTime())) return { error: 'expiresAt 必须是合法日期' };
  if (![null, undefined, '', 'requests', 'tokens', 'usd'].includes(body.quotaType)) return { error: 'quotaType 必须是 requests/tokens/usd' };
  t.quotaType = body.quotaType || null;
  t.quotaLimit = body.quotaLimit != null ? Number(body.quotaLimit) : null;
  if (t.quotaLimit != null && (!Number.isFinite(t.quotaLimit) || t.quotaLimit < 0)) return { error: 'quotaLimit 必须是非负有限数' };
  if (body.allowedModels != null && (!Array.isArray(body.allowedModels) || body.allowedModels.some((v) => typeof v !== 'string' || !v.trim()))) {
    return { error: 'allowedModels 必须是非空字符串数组' };
  }
  t.allowedModels = Array.isArray(body.allowedModels) ? [...new Set(body.allowedModels.map((v) => v.trim()).filter(Boolean))] : [];
  t.rpm = body.rpm != null ? Number(body.rpm) : null;
  if (t.rpm != null && (!Number.isFinite(t.rpm) || t.rpm < 0)) return { error: 'rpm 必须是非负有限数' };
  return { token: t };
}

function deleteToken(cfg, id) {
  const before = cfg.tokens.length;
  cfg.tokens = cfg.tokens.filter((t) => t.id !== id);
  return cfg.tokens.length < before;
}

// ---- 鉴权与限制校验 ----
const rpmWindow = new Map(); // tokenId -> 时间戳数组

function rpmHit(tokenId, rpm) {
  if (!rpm) return false;
  const now = Date.now();
  const arr = (rpmWindow.get(tokenId) || []).filter((ts) => now - ts < 60000);
  if (arr.length >= rpm) {
    rpmWindow.set(tokenId, arr);
    return true;
  }
  arr.push(now);
  rpmWindow.set(tokenId, arr);
  return false;
}

function isExpired(t) {
  if (!t.expiresAt) return false;
  const d = new Date(t.expiresAt);
  return !Number.isFinite(d.getTime()) || d.getTime() <= Date.now();
}

// 验证请求 Key：返回 { ok, master, token, error, status }
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function authenticate(cfg, key) {
  if (!key) return { ok: false, error: '缺少 API Key', status: 401 };
  if (safeEqual(key, cfg.gateway.apiKey)) return { ok: true, master: true };
  const t = findToken(cfg, key);
  if (!t) return { ok: false, error: '无效的 API Key', status: 401 };
  if (isExpired(t)) return { ok: false, error: `令牌「${t.name}」已于 ${t.expiresAt} 过期`, status: 403 };
  if (t.enabled === false) return { ok: false, error: `令牌「${t.name}」已禁用`, status: 403 };
  if (rpmHit(t.id, t.rpm)) return { ok: false, error: `令牌「${t.name}」触发 RPM 限流（${t.rpm}/分钟）`, status: 429 };
  if (t.quotaType === 'requests' && t.quotaLimit != null) {
    const used = quota.getTokenUsage(t.id).total.calls;
    if (used >= t.quotaLimit) return { ok: false, error: `令牌「${t.name}」请求额度已用尽（${used}/${t.quotaLimit}）`, status: 429 };
  }
  if (t.quotaType === 'tokens' && t.quotaLimit != null) {
    const used = quota.getTokenUsage(t.id).total;
    if (used.tokensIn + used.tokensOut >= t.quotaLimit) return { ok: false, error: `令牌「${t.name}」token 额度已用尽`, status: 429 };
  }
  if (t.quotaType === 'usd' && t.quotaLimit != null) {
    const used = quota.getTokenUsage(t.id).total;
    if ((used.usd || 0) >= t.quotaLimit) return { ok: false, error: `令牌「${t.name}」美元预算已用尽（$${(used.usd || 0).toFixed(2)}/${t.quotaLimit}）`, status: 429 };
  }
  return { ok: true, token: t };
}

// 令牌的模型范围：allowedModels 为空=不限；支持裸 id / provider/model / provider/* 
function matchModelScope(t, modelSpec, providerName) {
  const scope = (t && t.allowedModels || []).filter(Boolean);
  if (!scope.length) return true;
  if (!modelSpec || modelSpec === 'auto') return true; // auto 由 buildChain 再过滤
  for (const s of scope) {
    if (s.endsWith('/*') && providerName && modelSpec.startsWith(s.slice(0, -1))) return true;
    if (s === modelSpec) return true;
  }
  return false;
}

// 把令牌模型范围转成 qualifiedId 白名单（用于 auto 路由时过滤链路）
function scopeToQualifiedIds(cfg, t) {
  const scope = (t && t.allowedModels || []).filter(Boolean);
  if (!scope.length) return null; // 不限
  const set = new Set();
  for (const p of cfg.providers) {
    if (!p.enabled) continue;
    for (const m of p.models || []) {
      const q = `${p.name}/${m.id}`;
      for (const s of scope) {
        if (s.endsWith('/*') && q.startsWith(s.slice(0, -1))) set.add(q);
        else if (s === m.id || s === q) set.add(q);
      }
    }
  }
  return set;
}

module.exports = { genKey, genId, listTokens, findToken, upsertToken, deleteToken, authenticate, matchModelScope, scopeToQualifiedIds };
