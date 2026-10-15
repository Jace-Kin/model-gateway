'use strict';
const https = require('https');
const http = require('http');
const { URL } = require('url');

// ============ 官方额度探测 ============
// 每家渠道尝试一组适配器，返回规范化剩余额度；结果缓存，供路由跳过已耗尽渠道 & 管理台展示。
// 注意：多数平台没有"官方剩余配额查询 API"，能查的查官方，查不了的退化为 静态官方免费限额 + 本地今日计数。

function httpGet(url, headers = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const req = (isHttps ? https : http).request(
      { hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), path: u.pathname + u.search, method: 'GET', headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let body = null;
          try { body = JSON.parse(text); } catch (_) {}
          resolve({ status: res.statusCode, body, text });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function fmtDate(d) { return d.toISOString().slice(0, 10); }

// ---- 适配器 1：OpenRouter 官方 Key 接口（已确认） ----
// 免费 :free 模型限频（官方源码常量）：RPM=20；未充值 50 次/天，历史充值 ≥$10 则 1000 次/天
// free 日限按请求计数：localStat.freeCalls 只累计成功调用的免费模型，比渠道总数更接近官方口径
async function probeOpenRouter(p, localStat = null) {
  if (p.name !== 'openrouter' || !p.apiKey) return null;
  const r = await httpGet('https://openrouter.ai/api/v1/key', { Authorization: `Bearer ${p.apiKey}` });
  if (r.status !== 200 || !r.body?.data) throw new Error(`HTTP ${r.status}`);
  const d = r.body.data;
  const limit = d.limit == null ? null : Number(d.limit);
  const usage = Number(d.usage || 0);
  const remaining = d.limit_remaining != null ? Number(d.limit_remaining)
    : limit == null ? null : Math.max(0, limit - usage);
  const dailyCap = d.is_free_tier === false ? 1000 : 50;
  return {
    ok: true, source: 'openrouter-key', kind: 'credits',
    limit, used: usage, remaining, unit: 'USD',
    dailyCap, usedToday: (localStat && localStat.freeCalls) || 0,
    creditsToday: d.usage_daily != null ? Number(d.usage_daily) : null,
    rpm: 20,
    note: (d.is_free_tier === false ? '已充值 ≥$10（free 模型 1000 次/天）' : '从未充值（free 模型 50 次/天）') + ' · 今日 free 成功 ' + ((localStat && localStat.freeCalls) || 0) + ' 次',
    checkedAt: Date.now(),
  };
}

// ---- 适配器 2：GLM Coding Plan 配额（open.bigmodel.cn 实测可用；api.z.ai 同构） ----
// 真实响应：{code:200, data:{limits:[{type:"CREDIT_LIMIT",unit:3|6,number,usage,currentValue,remaining,percentage,nextResetTime}],level}}
// unit:3 = 5 小时窗口，unit:6 = 每周窗口；无套餐返回 code:500
async function probeGlmQuota(p) {
  if (!p.apiKey) return null;
  let base = null;
  if (p.name === 'bigmodel') base = 'https://open.bigmodel.cn';
  else if (p.name === 'zai') base = 'https://api.z.ai';
  if (!base) return null;
  const r = await httpGet(`${base}/api/monitor/usage/quota/limit`, { Authorization: `Bearer ${p.apiKey}` });
  if (r.status !== 200 || !r.body) throw new Error(`HTTP ${r.status}`);
  const b = r.body;
  if (b.code !== 200 || !b.data) throw new Error(b.msg || '无 Coding Plan');
  const limits = (b.data.limits || []).map((l) => ({
    window: l.unit === 3 ? '5h' : l.unit === 6 ? 'week' : String(l.unit),
    limit: l.number != null && l.usage != null ? l.usage : null, // usage 为窗口总积分
    used: l.currentValue,
    remaining: l.remaining,
    percentage: l.percentage,
    nextReset: l.nextResetTime || null,
  }));
  const exhausted = limits.every((l) => l.remaining != null && l.remaining <= 0);
  const fiveH = limits.find((l) => l.window === '5h');
  const week = limits.find((l) => l.window === 'week');
  let note = `GLM ${b.data.level || ''}：`;
  if (fiveH) note += `5h 窗口剩 ${fiveH.remaining}/${fiveH.limit}`;
  if (week) note += ` · 周窗口剩 ${week.remaining}/${week.limit}`;
  return {
    ok: true, source: 'glm-quota', kind: 'credits',
    limit: fiveH?.limit ?? null, used: fiveH?.used ?? null, remaining: fiveH?.remaining ?? null,
    unit: '积分', exhausted,
    windows: limits,
    note, level: b.data.level || null,
    checkedAt: Date.now(),
  };
}

// ---- 适配器 3：one-api/new-api 系中转站通用计费端点（已确认，apihub 实测可用） ----
async function probeBilling(p) {
  if (!p.apiKey) return null;
  const base = p.baseURL.replace(/\/+$/, '');
  const sub = await httpGet(`${base}/dashboard/billing/subscription`, { Authorization: `Bearer ${p.apiKey}` });
  if (sub.status !== 200 || !sub.body) throw new Error(`subscription HTTP ${sub.status}`);
  const hard = sub.body.hard_limit_usd ?? sub.body.system_hard_limit_usd;
  if (hard == null) throw new Error('响应无 hard_limit_usd');
  let used = null;
  const end = new Date(Date.now() + 86400000);
  const start = new Date(end.getFullYear(), end.getMonth(), 1);
  const usage = await httpGet(`${base}/dashboard/billing/usage?start_date=${fmtDate(start)}&end_date=${fmtDate(end)}`, { Authorization: `Bearer ${p.apiKey}` });
  if (usage.status === 200 && usage.body && usage.body.total_usage != null) {
    used = Number(usage.body.total_usage) / 100; // 端点单位是美分
  }
  const limit = Number(hard);
  const unlimited = limit >= 1e8;
  return {
    ok: true, source: 'billing-api', kind: 'usd',
    limit: unlimited ? null : limit,
    used: used ?? null,
    remaining: unlimited || used == null ? null : Math.max(0, limit - used),
    unit: 'USD',
    note: unlimited ? '站点额度：不限（按量计费）' : (used == null ? '总额度上限（当月用量未提供）' : '当月额度'),
    checkedAt: Date.now(),
  };
}

// ---- 适配器 4：静态官方免费限额 + 本地今日计数 ----
// 官方文档值（截至 2026-09 调研；无官方查询 API 的平台以此估算剩余）
const STATIC_LIMITS = {
  google: {
    // Gemini API 免费层（无配额查询 API；RPD 太平洋时间午夜重置）
    perModel: { 'gemini-2.5-pro': 100, 'gemini-2.5-flash': 250, 'gemini-2.5-flash-lite': 1000 },
    defaultRpd: 250,
    rpdNote: '免费层无配额查询 API；按模型 RPD（pro 100 / flash 250 / flash-lite 1000 次/天），太平洋午夜重置',
    rpm: 10,
  },
  huggingface: {
    // Inference Providers：免费号 $0.10/月 credits，无查询 API
    kind: 'usd', monthly: 0.10,
    rpdNote: '免费账号 $0.10 credits/月（无查询 API，按月重置）',
    rpm: null,
  },
  sensenova: { rpdNote: '官方未公开限频与余额接口（实测 billing 端点 404），以平台公告为准', rpm: null },
  modelscope: {
    // 官方（modelscope.cn/docs/magicube/intro · API-Inference/limits，2026-09 核对）：
    // API-Inference 免费提供，按次扣魔粒：轻量 0.5 / 主流 1 / 旗舰 2 魔粒/次（余额充足即可调用）；
    // 每日登录得 200 短期魔粒 + 绑阿里云再得 50（当日有效），魔粒不可购买、无按 token 计费；并发动态限速无固定 RPM。
    // 魔粒余额接口 /openapi/v1/magicubes/balance 需登录态，渠道未配 Token → 只展示官方规则 + 本地计数。
    rpdNote: '免费（魔粒体系）：按次扣魔粒 轻量0.5/主流1/旗舰2；每日登录200+绑云50魔粒（约125~500次/日随档位）；无token计费，动态限速',
    rpm: null,
  },
};

async function probeStatic(p, localStat = null) {
  const s = STATIC_LIMITS[p.name];
  if (!s) return null;
  if (s.kind === 'usd') {
    return {
      ok: true, source: 'static', kind: 'usd',
      limit: s.monthly, used: null, remaining: null, unit: 'USD',
      usedToday: (localStat && localStat.calls) || 0, note: s.rpdNote, checkedAt: Date.now(),
    };
  }
  return {
    ok: true, source: 'static', kind: 'requests',
    limit: null, used: null, remaining: null, unit: '次',
    usedToday: (localStat && localStat.calls) || 0,
    perModel: s.perModel || null,          // 按模型 RPD（google）
    perModelUsed: localStat ? (localStat.models || {}) : {},
    note: s.rpdNote,
    checkedAt: Date.now(),
  };
}

// ---- 探测入口：按顺序尝试，返回第一个成功结果；全部失败返回 unsupported ----
// localStat: getDayStat(name) 的实时快照 { calls, freeCalls, models }
async function probeProvider(p, localStat = null) {
  const adapters = [probeOpenRouter, probeGlmQuota, probeBilling];
  const errors = [];
  for (const fn of adapters) {
    try {
      const r = await fn(p, localStat);
      if (r) return r;
    } catch (e) { errors.push(e?.message || String(e)); }
  }
  try {
    const r = await probeStatic(p, localStat);
    if (r) return r;
  } catch (_) {}
  // 把探测中的明确结论透传（Key 过期 / 无套餐），不再笼统说"官方未提供接口"
  const all = errors.join(' | ');
  if (/不存在coding plan|no coding plan/i.test(all)) {
    return { ok: false, source: 'no-plan', note: 'Key 有效但没有 Coding Plan 套餐（官方接口确认）；额度不适用，仅显示本地统计', checkedAt: Date.now() };
  }
  if (/expired|过期|不正确|invalid/i.test(all)) {
    return { ok: false, source: 'key-invalid', note: `Key 无效或已过期（官方返回：${all.slice(0, 60)}）——请在渠道设置更新 Key`, checkedAt: Date.now() };
  }
  return { ok: false, source: 'unsupported', note: '官方未提供额度查询接口，仅显示本地统计', checkedAt: Date.now() };
}

// 官方额度耗尽判定（供路由跳过）：只在结果足够新鲜时生效
function isExhausted(q) {
  if (!q || !q.ok || Date.now() - q.checkedAt > 15 * 60000) return false;
  if (q.exhausted === true) return true; // GLM 全部窗口积分为 0
  if ((q.kind === 'credits' || q.kind === 'usd') && q.remaining != null && q.remaining <= 0) return true;
  // 渠道级只处理账户级额度；模型级 dailyCap/perModel 由 isModelExhausted 处理
  return false;
}

// 按模型级耗尽判定：链路循环逐条拦截（entry.model.id 对照）
// OpenRouter dailyCap → 只拦 free 模型；Google perModel RPD → 拦配置表中出现的模型
function isModelExhausted(q, modelId, isFree) {
  if (!q || !q.ok || Date.now() - q.checkedAt > 15 * 60000) return false;
  if (q.kind === 'credits' && q.dailyCap != null && isFree) {
    return (q.usedToday ?? 0) >= q.dailyCap; // 账号级 free 日限 → 渠道所有 free 模型一起耗尽
  }
  if (q.kind === 'requests' && q.perModel) {
    const cap = q.perModel[modelId];
    if (cap == null) return false;
    return ((q.perModelUsed || {})[modelId]?.calls ?? 0) >= cap;
  }
  return false;
}

module.exports = { probeProvider, probeStatic, isExhausted, isModelExhausted };
