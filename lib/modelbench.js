'use strict';
// ============ 模型能力基准（arena.ai 排行榜快照 + 模糊匹配 + 能力分档） ============
// 数据源：https://arena.ai/leaderboard 的 Overall 排名快照（lib/arena-snapshot.json，抓取日见 fetchedAt）
// 命中策略：模型 ID 取末段（剥供应商前缀）→ 精确归一化匹配 → 剥修饰后缀前缀匹配
// 未上榜模型回退命名/价格启发（modelTier），打 'estimated' 来源标记
// 分档规则（按 Overall 排名，榜内共约 400 个已评分模型）：
//   rank ≤ 80   → deep（第一梯队，头部主干模型）
//   rank ≤ 200  → std（第二梯队）
//   rank > 200  → lite（第三梯队）
//   无数据      → 启发式（原 modelTier 规则）

const fs = require('fs');
const path = require('path');

const SNAPSHOT_PATH = path.join(__dirname, 'arena-snapshot.json');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

let snapshotCache = null;
function loadSnapshot() {
  if (snapshotCache) return snapshotCache;
  try {
    const j = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf-8'));
    // 归一化键表 + 保序数组（供前缀匹配用，按 rank 升序 = 榜单顺序）
    const rows = j.rows || [];
    snapshotCache = {
      fetchedAt: j.fetchedAt || null,
      source: j.source || 'arena.ai/leaderboard',
      exact: new Map(rows.map((r) => [norm(r.model), r])),
      ordered: rows,
      count: rows.length,
    };
  } catch {
    snapshotCache = { fetchedAt: null, source: null, exact: new Map(), ordered: [], count: 0 };
  }
  return snapshotCache;
}

// 匹配：返回 { rank, matchedModel, method: 'exact'|'prefix' } 或 null
function arenaLookup(id) {
  const snap = loadSnapshot();
  if (!snap.count) return null;
  let n = norm(String(id).split('/').pop());
  if (n.length < 3) return null;
  const exact = snap.exact.get(n);
  if (exact) return { rank: exact.rank, matchedModel: exact.model, method: 'exact' };
  // 剥修饰后缀再前缀匹配（glm-5.2 → glm-5.2-max；kimi-k3 → kimi-k3-max）
  const stripped = n.replace(/(high|max|preview|latest|exp|free|chat|instruct|0414|0731|0813|v[0-9]+)$/, '');
  if (stripped.length >= 5) {
    const loose = snap.ordered.find((r) => norm(r.model).startsWith(stripped));
    if (loose) return { rank: loose.rank, matchedModel: loose.model, method: 'prefix' };
  }
  return null;
}

// 能力分档：rank 数据优先，启发式兜底。返回 { tier, source, rank? }
function modelTierSmart(model) {
  const hit = arenaLookup(model.id);
  if (hit) {
    const tier = hit.rank <= 80 ? 'deep' : hit.rank <= 200 ? 'std' : 'lite';
    return { tier, source: 'arena', rank: hit.rank, matchedModel: hit.matchedModel, method: hit.method };
  }
  // 启发式兜底（与旧 modelTier 一致），标注 estimated
  const n = String(model.id || '').toLowerCase();
  if (/flash|lite|mini|nano|fast|air|-8b|-4b|-3b/.test(n)) return { tier: 'lite', source: 'estimated' };
  if (/pro\b|ultra|opus|max\b|thinking|reasoning|-70b|-120b|-253b|550b/.test(n) || (model.priceIn != null && model.priceIn >= 1)) return { tier: 'deep', source: 'estimated' };
  return { tier: 'std', source: 'estimated' };
}

// smart 重排：hard 取能力最强在前，simple 取最轻在后置前，其余档兜底
// entries: [{ qualifiedId, model }]；返回新数组（原相对顺序在同等 tier 内保持）
// tierFn 可注入（测试用 fake，默认 modelTierSmart）
function reorderGroupByCapability(entries, difficulty, tierFn = modelTierSmart) {
  const scored = entries.map((e, idx) => ({ e, idx, t: tierFn(e.model) }));
  const order = { deep: 0, std: 1, lite: 2 };
  const want = difficulty === 'hard' ? 'deep' : difficulty === 'simple' ? 'lite' : 'std';
  // 主序：命中的 want 档按能力升序/降序排前；兜底档按 order
  const picked = scored.filter((x) => x.t.tier === want);
  const rest = scored.filter((x) => x.t.tier !== want);
  // 同档内按 rank（能力）排序：hard 想要能力最强的先试？——不，hard 用能力最强做链头，失败再降级；
  // simple 用能力最弱（最便宜最快）做链头，失败再升级
  const byRank = (a, b) => (a.t.rank ?? Infinity) - (b.t.rank ?? Infinity);
  if (want === 'deep') picked.sort((a, b) => byRank(a, b));          // rank 小 = 能力强 = 链头
  else picked.sort((a, b) => byRank(b, a));                           // simple: rank 大 = 能力弱 = 链头（省额度）
  rest.sort((a, b) => order[a.t.tier] - order[b.t.tier]);
  return [...picked, ...rest].map((x) => x.e);
}

module.exports = { modelTierSmart, reorderGroupByCapability, loadSnapshot };
