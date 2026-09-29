'use strict';

// ============ 任务类型识别（关键词匹配） ============
const KEYWORDS = {
  code_search: [
    '搜索代码', '查找文件', '文件查找', '定位代码', '找找', 'grep', '搜索函数', '查找函数',
    'search code', 'find file', 'locate', '搜索这个', '查找这个', '在哪里', 'which file',
    '搜索一下', '帮我搜索', '函数', '代码', '查一下', '找一下', '实现逻辑',
  ],
  architecture_analysis: [
    '架构分析', '架构设计', '深度调试', '重构', '数据流', '依赖关系', '设计模式', '调用链',
    'architecture', 'refactor', 'debug', '为什么这样设计', '工作原理', '执行流程', '分析系统',
  ],
  content_writing: [
    '撰写', '文案', '审稿', '改写', '润色', '写一篇', '文章', '公众号', '小红书',
    '知乎', '周报', '日报', '总结', '翻译', '文案', 'write', 'essay', '写一下',
  ],
  visual_task: [
    '图片', '配图', '识别图', '看图', '这张图', '视觉', '截图', '画一张', '生成图片', '海报',
    'image', 'picture', 'photo', 'draw', '封面',
  ],
};

function detectTaskType(text) {
  const lower = (text || '').toLowerCase();
  let best = { type: 'general', score: 0 };
  for (const [type, words] of Object.entries(KEYWORDS)) {
    let score = 0;
    for (const w of words) {
      if (lower.includes(w.toLowerCase())) score += w.length; // 长关键词权重更高
    }
    if (score > best.score) best = { type, score };
  }
  return best.type;
}

// 从 messages 中提取用户最新消息文本
function extractText(messages) {
  const parts = [];
  for (const m of messages || []) {
    if (typeof m.content === 'string') parts.push(m.content);
    else if (Array.isArray(m.content)) {
      for (const c of m.content) {
        if (c && typeof c.text === 'string') parts.push(c.text);
      }
    }
  }
  return parts.join('\n');
}

// ============ 视觉请求检测（含图则强制走视觉模型链路） ============
function isVisionRequest(messages) {
  for (const m of messages || []) {
    if (Array.isArray(m.content)) {
      for (const c of m.content) {
        if (c && (c.type === 'image_url' || c.type === 'image' || c.image_url)) return true;
      }
    }
  }
  return false;
}

// ============ 构建调用链路 ============
// modelSpec 可能是：undefined/'auto'（自动路由）、'provider/model'（限定供应商）、裸 'model-id'
// opts: { vision, allowedIds }  allowedIds=Set(qualifiedId)，令牌模型范围过滤
function buildChain(modelSpec, taskType, cfg, modelIndex, opts = {}) {
  let chain = [];
  if (modelSpec && modelSpec !== 'auto' && modelSpec !== 'router') {
    const entry = modelIndex.byQualified.get(modelSpec) || modelIndex.byPlain.get(modelSpec);
    if (!entry) throw new Error(`未知模型: ${modelSpec}`);
    chain = [entry];
    // 主选失败后追加同任务类型链路做兜底（去重）
    const fallback = (cfg.chains[taskType] || cfg.chains.general)
      .map((q) => modelIndex.byQualified.get(q))
      .filter(Boolean)
      .filter((e) => e.qualifiedId !== entry.qualifiedId);
    chain = chain.concat(fallback);
  } else {
    chain = (cfg.chains[taskType] || cfg.chains.general)
      .map((q) => modelIndex.byQualified.get(q))
      .filter(Boolean);
  }
  // 含图请求：仅保留 vision 模型
  if (opts.vision) {
    chain = chain.filter((e) => e.model.vision === true);
  }
  // 令牌模型范围过滤
  if (opts.allowedIds) {
    chain = chain.filter((e) => opts.allowedIds.has(e.qualifiedId));
  }
  return chain;
}

// ============ weighted 策略：链路头部按供应商权重随机选首选 ============
// poolSize 条参与随机（默认 3），权重=provider.weight，其余按链路顺序兜底
function weightedShuffle(chain, poolSize) {
  if (chain.length <= 1) return chain;
  const n = Math.min(chain.length, Math.max(1, poolSize || 3));
  const pool = chain.slice(0, n);
  const total = pool.reduce((s, e) => s + (e.provider.weight || 1), 0);
  let r = Math.random() * total;
  let picked = pool[pool.length - 1];
  for (const e of pool) {
    r -= (e.provider.weight || 1);
    if (r <= 0) { picked = e; break; }
  }
  const rest = chain.filter((e) => e !== picked);
  return [picked, ...rest];
}

// ============ embeddings 链路 ============
function buildEmbeddingChain(modelSpec, cfg, modelIndex, opts = {}) {
  if (modelSpec && modelSpec !== 'auto') {
    const entry = modelIndex.byQualified.get(modelSpec) || modelIndex.byPlain.get(modelSpec);
    if (!entry) throw new Error(`未知模型: ${modelSpec}`);
    if (entry.type !== 'embedding') throw new Error(`模型 ${modelSpec} 不是 embedding 模型`);
    return opts.allowedIds && !opts.allowedIds.has(entry.qualifiedId) ? [] : [entry];
  }
  const chain = [];
  const seen = new Set();
  // 先走配置的 embedding 链路
  for (const q of cfg.chains.embedding || []) {
    const e = modelIndex.byQualified.get(q);
    if (e && e.type === 'embedding' && !seen.has(q)) { chain.push(e); seen.add(q); }
  }
  // 兜底：所有启用的 embedding 模型按配置顺序
  for (const p of cfg.providers) {
    if (!p.enabled) continue;
    for (const m of p.models || []) {
      if ((m.type || 'chat') === 'embedding') {
        const q = `${p.name}/${m.id}`;
        if (!seen.has(q)) { chain.push(modelIndex.byQualified.get(q)); seen.add(q); }
      }
    }
  }
  return chain.filter(Boolean).filter((e) => !opts.allowedIds || opts.allowedIds.has(e.qualifiedId));
}

// ============ 任务难度检测（路由组 smart 开关用） ============
// 模型能力分档已迁移到 lib/modelbench.js（arena.ai 排行榜真实数据 + 启发式兜底）
// 难度关键词（simple 简单 / hard 深度）。检测不到命中时按 general=std 中间档处理。
const HARD_WORDS = [
  '架构', '重构', '深度调试', '设计模式', '依赖关系', '数据流', '根因', '排查', '性能优化', '算法', '推理', '逐步分析',
  'architecture', 'refactor', 'debug', 'algorithm', 'root cause', 'optimize', 'reason step', 'analyz',
  '设计一套', '完整方案', '技术选型', '迁移', '安全隐患', '并发', '分布式', '底层原理',
];
const SIMPLE_WORDS = [
  '翻译', '改写', '润色', '格式化', '总结', '摘要', '列出', '简述', '是什么', '你好', '在吗', '谢谢',
  'translate', 'format', 'summarize', 'list', 'hello', 'hi,', '谢谢', '两个字', '回复',
  '改个错别字', '换行', '标题', '起个名', '写个标题',
];
function detectDifficulty(text) {
  const lower = String(text || '').toLowerCase();
  const score = (words) => words.reduce((s, w) => s + (lower.includes(w.toLowerCase()) ? w.length : 0), 0);
  const hard = score(HARD_WORDS), simple = score(SIMPLE_WORDS);
  if (hard > simple && hard > 0) return 'hard';
  if (simple > hard && simple > 0) return 'simple';
  return 'std';
}

module.exports = { detectTaskType, detectDifficulty, extractText, isVisionRequest, buildChain, weightedShuffle, buildEmbeddingChain };
