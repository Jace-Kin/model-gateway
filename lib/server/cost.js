'use strict';

// ============ 成本引擎（7 维费率） ============
// 维度：未缓存输入 / 缓存读 / 缓存写(5m) / 缓存写(1h) / 推理输出 / 普通输出 / 其他维度
//
// 费率来源优先级（价格治理约定：只由渠道自有官方源写价）：
//   model.priceCacheRead / priceCacheWrite5m / priceCacheWrite1h / priceReasoning
//   → 缺失时按行业通行倍率从 priceIn/priceOut 推导（可由 model.cacheRates 覆盖）
//
// 倍率依据（公开定价惯例）：
//   缓存读 0.1×输入；缓存写 5m 1.25×输入；缓存写 1h 2×输入；推理 token 已含在输出费率内（不重复计费）

const DEFAULT_CACHE_RATES = {
  read: 0.1,        // cache read = 0.1 × input
  write5m: 1.25,    // 5 分钟缓存写入 = 1.25 × input
  write1h: 2.0,     // 1 小时缓存写入 = 2 × input
};

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function resolveRates(model) {
  const priceIn = num(model.priceIn, null);
  const priceOut = num(model.priceOut, null);
  const override = model.cacheRates || {};
  return {
    input: priceIn,
    output: priceOut,
    cacheRead: num(model.priceCacheRead, priceIn == null ? null : priceIn * num(override.read, DEFAULT_CACHE_RATES.read)),
    cacheWrite5m: num(model.priceCacheWrite5m, priceIn == null ? null : priceIn * num(override.write5m, DEFAULT_CACHE_RATES.write5m)),
    cacheWrite1h: num(model.priceCacheWrite1h, priceIn == null ? null : priceIn * num(override.write1h, DEFAULT_CACHE_RATES.write1h)),
    reasoning: num(model.priceReasoning, priceOut), // 推理 token 属输出，按输出费率
  };
}

// usage：extractUsage / normalizeUsage 的归一结果（tokensIn 为总账，含缓存与思维链）
// 兼容旧签名 calcCostResult(entry, tokensIn, tokensOut)
function toUsage(usage, tokensOut) {
  if (usage && typeof usage === 'object') return usage;
  const tin = num(usage, 0);
  return { tokensIn: tin, tokensOut: num(tokensOut, 0), uncachedIn: tin, cachedRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, reasoning: 0 };
}

function calcCostResult(entry, usage, tokensOut) {
  const model = entry.model || {};
  usage = toUsage(usage, tokensOut);
  if (model.billingMode === 'modelscope-magicube') {
    return { usd: 0, known: false, billingMode: model.billingMode };
  }
  if (entry.free === true) return { usd: 0, known: true, billingMode: 'free' };

  const rates = resolveRates(model);
  const anyRate = [rates.input, rates.output, rates.cacheRead].some((r) => r != null && r !== 0);
  if (!anyRate) {
    return { usd: 0, known: model.priceSource != null, billingMode: model.priceSource || 'no-public-price' };
  }

  const u = usage || {};
  const totalIn = num(u.tokensIn, 0);
  const totalOut = num(u.tokensOut, 0);
  const cachedRead = Math.min(num(u.cachedRead, 0), totalIn);   // 不变量：缓存读 ≤ 总输入
  const write5m = num(u.cacheWrite5m, 0);
  const write1h = num(u.cacheWrite1h, 0);
  const reasoning = num(u.reasoning, 0);
  const uncachedIn = Math.max(0, num(u.uncachedIn, totalIn - cachedRead - write5m - write1h));

  // 输出拆分：推理 token 单独按推理费率，其余为普通输出
  // （OpenAI/Anthropic 的 reasoning 已含在 completion_tokens 内，故减去；Gemini 同样归一后在内）
  const plainOut = Math.max(0, totalOut - reasoning);

  const usd =
    (uncachedIn / 1e6) * (rates.input || 0) +
    (cachedRead / 1e6) * (rates.cacheRead || 0) +
    (write5m / 1e6) * (rates.cacheWrite5m || 0) +
    (write1h / 1e6) * (rates.cacheWrite1h || 0) +
    (plainOut / 1e6) * (rates.output || 0) +
    (reasoning / 1e6) * (rates.reasoning || rates.output || 0);

  const breakdown = {
    uncachedIn, cachedRead, cacheWrite5m: write5m, cacheWrite1h: write1h,
    plainOut, reasoning,
  };
  const usedCacheRates = cachedRead > 0 || write5m > 0 || write1h > 0;

  return {
    usd,
    known: true,
    billingMode: 'token',
    breakdown,
    rates: usedCacheRates ? rates : null,   // 仅在真用到缓存维度时才暴露，避免误导
    cacheHitRate: num(u.cacheHitRate, 0),
    estimated: !!u.estimated,
  };
}

function calcCostUsd(entry, usage, tokensOut) {
  return calcCostResult(entry, usage, tokensOut).usd;
}

// 缓存盈亏平衡命中率：低于此值开缓存反而更贵
// S = h·(A) - (1-h)·B  →  h* = B / (A + B)，A=缓存读费率，B=缓存写费率（相对输入费率）
function cacheBreakEvenRate(model) {
  const r = resolveRates(model || {});
  if (r.cacheRead == null || r.cacheWrite5m == null) return null;
  const b = r.cacheWrite5m;
  const a = r.cacheRead;
  if (a + b <= 0) return null;
  return b / (a + b);
}

module.exports = { calcCostResult, calcCostUsd, cacheBreakEvenRate, DEFAULT_CACHE_RATES };
