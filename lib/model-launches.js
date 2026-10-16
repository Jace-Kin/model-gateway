'use strict';
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { fetchBaiDates } = require('./bai-launch-dates');
const { releaseMetaFromFeed } = require('./release-date');
const { fetchNvidiaDates, fetchAgnesDates } = require('./supplier-release-dates');

function parseRows(body, provider = 'openrouter', now = Date.now()) {
  const rows = Array.isArray(body?.data) ? body.data : body?.models;
  if (!Array.isArray(rows)) throw new Error('响应格式异常（缺模型数组）');
  const unique = new Map();
  for (const m of rows) {
    if (!m || typeof m !== 'object') continue;
    const id = m.id || m.model_name || m.name;
    if (typeof id !== 'string' || !id.trim()) continue;
    const mods = m.output_modalities || m.architecture?.output_modalities;
    if (Array.isArray(mods) && !mods.includes('text')) continue;
    if (['embedding', 'rerank', 'image', 'video', 'audio'].includes(m.type)) continue;
    const created = m.created;
    let ts = Number.isSafeInteger(created) && created > 0 && created * 1000 <= 8640000000000000 ? created * 1000 : null;
    if (provider === 'zenmux') {
      const day = typeof m.publish_time === 'string' && m.publish_time.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      ts = day ? validDay(+day[1], +day[2], +day[3]) : null;
    }
    unique.set(id, { model: id.replace(/^models\//, ''), ts, publishTime: typeof m.publish_time === 'string' ? m.publish_time : null,
      ...(provider === 'zenmux' ? { datePrecision: 'day' } : {}) });
  }
  const all = [...unique.values()];
  const values = new Set(all.filter(e => e.ts != null).map(e => e.ts));
  // 单一时间批量填充不能作为上线证据；不将抓取时间或模型名当作日期。
  const placeholder = provider !== 'openrouter' && provider !== 'zenmux' && all.length > 1 && values.size === 1;
  const entries = all.filter(e => !placeholder && e.ts != null && e.ts >= Date.UTC(2000, 0, 1) && e.ts <= now);
  return { entries, total: all.length, unknownDateCount: all.length - entries.length, placeholder };
}

const FEEDS = {
  agnes: { kind: 'details', sourceURL: 'https://wiki.agnes-ai.com/en/docs', dateVerified: true, dateBasis: 'supplier_publish_time', dateNote: '供应商文档公布日期（日精度）；agnes-3.0-flash 按用户确认采用2026-09-11评测访问日期', coverageNote: '仅覆盖 agnes-3.0-flash 与 agnes-2.5-pro；3.0-flash 日期按用户指定，不是官方发布声明', load: fetchAgnesDates },
  bai: { kind: 'html', sourceURL: 'https://docs.b.ai/llmservice/models/kimi-k3', dateVerified: true, dateBasis: 'supplier_publish_time', dateNote: '供应商详情页公布日期（日精度）', coverageNote: '从官方详情侧栏自动发现模型日期', load: fetchBaiDates },
  tokenrouter: { kind: 'html', sourceURL: 'https://www.tokenrouter.com/blog/tokenrouter-announces-day-0-availability-of-self-hosted-glm-5-3/', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: '官方可用性公告日期（日精度）', coverageNote: '仅覆盖 z-ai/glm-5.3 的 day-0 公告；不是全站上新订阅' },
  nvidia: { kind: 'details', sourceURL: 'https://build.nvidia.com', dateVerified: true, dateBasis: 'supplier_publish_time', dateNote: '供应商详情页 Release Date（日精度）', coverageNote: '自动核对4个已确认模型详情页；其余模型日期尚未覆盖', load: fetchNvidiaDates },
  openrouter: { sourceURL: 'https://openrouter.ai/api/v1/models', dateVerified: true, dateBasis: 'supplier_directory_created', dateStatus: 'verified', dateNote: 'OpenRouter 官方模型目录 created（按供应商渠道可用时间治理）' },
  zenmux: { sourceURL: 'https://zenmux.ai/api/v1/models', dateVerified: true, dateBasis: 'supplier_publish_time', dateNote: '供应商详情页 Publish time（日精度）；按供应商公布日期纳入' },
  // 官方发布公告：日期标签=模型在该渠道上线的公告日（day 精度），与 OpenRouter 同为「渠道上线」证据
  zai: { kind: 'text', sourceURL: 'https://docs.z.ai/release-notes/new-released.md', dateVerified: true },
  bigmodel: { kind: 'text', sourceURL: 'https://docs.bigmodel.cn/cn/update/new-releases.md', dateVerified: true },
  google: { kind: 'html', sourceURL: 'https://ai.google.dev/gemini-api/docs/changelog?hl=en', dateVerified: true },
  bailian: { kind: 'html', sourceURL: 'https://help.aliyun.com/zh/model-studio/newly-released-models', dateVerified: true },
  siliconflow: { kind: 'html', sourceURL: 'https://docs.siliconflow.cn/docs/release-notes/overview', dateVerified: true, coverageNote: '官方发布说明；不保证涵盖官网新闻中的全部模型上新' },
  orcarouter: { kind: 'html', sourceURL: 'https://www.orcarouter.ai/blog/union-alpha-leak', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: '官方博客可用性公告日期（日精度）', coverageNote: '仅覆盖 Union Alpha 免费模型官方公告；不是全站上新订阅' },
  // —— 2026-10 新增渠道：官方公告/新闻/发布页（已核实日期源；模型级日期解析后续增强）——
  deepseek: { kind: 'text', sourceURL: 'https://api-docs.deepseek.com/news', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'DeepSeek 官方 News/Changelog 页面（模型级日期待解析）' },
  moonshot: { kind: 'text', sourceURL: 'https://platform.kimi.com/docs/changelog', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'Kimi API 开放平台更新日志（模型级日期待解析）' },
  stepfun: { kind: 'text', sourceURL: 'https://platform.stepfun.com/', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: '阶跃星辰开放平台公告（模型级日期待解析）' },
  minimax: { kind: 'text', sourceURL: 'https://platform.minimax.cn/docs/pricing/overview', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'MiniMax 开放平台定价/更新文档（模型级日期待解析）' },
  together: { kind: 'text', sourceURL: 'https://www.together.ai/blog', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'Together AI 官方博客（模型级日期待解析）' },
  novita: { kind: 'text', sourceURL: 'https://novita.ai/blog/', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'Novita AI 官方博客（模型级日期待解析）' },
  groq: { kind: 'text', sourceURL: 'https://groq.com/news', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'Groq 官方 News 页面（模型级日期待解析）' },
  fireworks: { kind: 'text', sourceURL: 'https://fireworks.ai/blog', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'Fireworks AI 官方博客（模型级日期待解析）' },
  deepinfra: { kind: 'text', sourceURL: 'https://deepinfra.com/blog', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'DeepInfra 官方博客（模型级日期待解析）' },
  unisound: { kind: 'text', sourceURL: 'https://maas.unisound.com/docs/price/overview', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: '云知声 Token Hub 文档/定价（模型级日期待解析）' },
  cavoti: { kind: 'text', sourceURL: 'https://cavoti.com/zh-cn/', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'Cavoti 官网（模型级日期待解析）' },
  atria: { kind: 'text', sourceURL: 'https://atria-asi.ai/', dateVerified: true, dateBasis: 'availability_announcement_date', dateNote: 'Atria 官网（模型级日期待解析）' },
  aihubmix: { kind: 'text', sourceURL: 'https://aihubmix.com/call/notc', dateVerified: true, dateBasis: 'supplier_publish_time', dateNote: 'AIHubMix 官方上新公告（供应商公布日期，日精度）' },
};
for (const [name, feed] of Object.entries(FEEDS)) {
  if (feed.kind === 'text') { feed.parseText = (text, nowTs) => parseUpdateBlocks(text, nowTs); continue; }
  if (feed.kind === 'html') { feed.parseText = { google: parseGoogleChangelog, bailian: parseBailianTable, siliconflow: parseSiliconFlowNotes, orcarouter: parseOrcaBlog, bai: parseBaiDetail, tokenrouter: parseTokenRouterBlog }[name]; continue; }
  feed.parse = body => parseRows(body, name, 8640000000000000).entries.map(e => name === 'openrouter' ? { model: e.model, ts: e.ts } : e);
}

// 2026-10 新增渠道：官方公告页用通用解析器尝试提取「模型名+日期」；
// SPA 页面服务器端拿不到正文时会如实返回空（不误报）。AIHubMix 使用官方上新公告 API 解析。
FEEDS.aihubmix.parseText = (text) => parseAihubmixNotc(text);
for (const name of ['unisound','cavoti','atria','deepseek','moonshot','stepfun','minimax','together','novita','groq','fireworks','deepinfra']) {
  FEEDS[name].parseText = (text, nowTs) => parseGenericModelAnnouncements(text, nowTs);
}

// 非「模型」公告词（套餐/产品/功能），命中即整块跳过，避免把产品动态当模型上线
const NON_MODEL = /(coding plan|订阅|套餐|团队版|价格|免费额度|活动|赠品|积分|功能优化|体验优化|下线|下线公告|接口调整)/i;

// Google 官方 changelog 的模型 ID 前缀白名单（避免把函数名/参数名当模型）
const GOOGLE_MODEL_PREFIX = /^(?:gemini|imagen|veo|lyria|antigravity|nano-banana|deep-research|gemma|aqa)(?:[.-][a-z0-9.-]+)?$/i;

function validDay(year, month, day) {
  const ts = Date.UTC(year, month - 1, day);
  const d = new Date(ts);
  return year >= 2000 && d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? ts : null;
}

// 文档路径 slug 不一定是 API 模型 ID；优先使用公告标题中的模型名称。
function parseUpdateBlocks(text, nowTs) {
  if (typeof text !== 'string') throw new Error('响应不是 Markdown');
  const out = [];
  if (!/<Update\s+label="\d{4}-\d{1,2}-\d{1,2}"/.test(text)) throw new Error('公告结构无法识别');
  for (const m of text.matchAll(/<Update\s+label="(\d{4})-(\d{1,2})-(\d{1,2})"([^>]*)>([\s\S]*?)<\/Update>/g)) {
    const ts = validDay(+m[1], +m[2], +m[3]);
    if (ts == null || ts > nowTs) continue;
    const title = m[4].match(/description="([^"]*)"/)?.[1] || '';
    if (NON_MODEL.test(title)) continue;
    const ids = new Set();
    const names = [...title.matchAll(/\bGLM-([0-9][A-Za-z0-9.\-]*)/gi)];
    for (const name of names.length ? names : m[5].matchAll(/\bGLM-([0-9][A-Za-z0-9.\-]*)/gi)) ids.add(('glm-' + name[1]).toLowerCase().replace(/[.\-]+$/, ''));
    for (const id of ids) if (id.length > 3) out.push({ model: id, ts, datePrecision: 'day' });
  }
  const byModel = new Map();
  for (const e of out) { const prev = byModel.get(e.model); if (!prev || e.ts < prev.ts) byModel.set(e.model, e); } // 同模型多次公告取首次上线
  return [...byModel.values()];
}

// Gemini API 官方 changelog：<h2 id="09-15-2026">September 15, 2026</h2> 段落内 <code> 模型 id
function parseGoogleChangelog(html, nowTs) {
  if (typeof html !== 'string') throw new Error('响应不是 HTML');
  const out = [];
  if (!/<h2 id="\d{2}-\d{2}-\d{4}"/.test(html)) throw new Error('公告结构无法识别');
  for (const m of html.matchAll(/<h2 id="(\d{2})-(\d{2})-(\d{4})"[^>]*>[^<]+<\/h2>([\s\S]*?)(?=<h2\b|$)/g)) {
    const ts = validDay(+m[3], +m[1], +m[2]);
    if (ts == null || ts > nowTs) continue;
    const sections = m[4].split(/(?=<li><p><strong>)/);
    for (const section of sections) {
      const intro = section.split(/<ul>/)[0].replace(/<[^>]+>/g, ' ');
      if (/\b(shutdown|deprecated|deprecation|retired|price|rate limit)\b/i.test(intro)) continue;
      for (const code of section.matchAll(/<code[^>]*>([^<]+)<\/code>/g)) {
        const model = code[1].replace(/&quot;/g, '"').trim();
        if (!GOOGLE_MODEL_PREFIX.test(model)) continue;
        out.push({ model, ts, datePrecision: 'day' });
      }
    }
  }
  const byModel = new Map();
  for (const e of out) { const prev = byModel.get(e.model); if (!prev || e.ts < prev.ts) byModel.set(e.model, e); }
  return [...byModel.values()];
}

// 百炼官方「模型上架」表：行 = <td>…类型…</td><td>YYYY-MM-DD</td><td><code>模型ID</code></td>…
function parseBailianTable(html, nowTs) {
  if (typeof html !== 'string') throw new Error('响应不是 HTML');
  const out = [];
  if (!/<table\b/.test(html) || !/模型(?:<[^>]+>)*类型/.test(html)) throw new Error('公告结构无法识别');
  for (const tr of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(c => c[1].replace(/<[^>]+>/g, '').trim());
    if (cells.length < 3 || !cells[0]) continue;
    if (/下线|涨价|降价|价格调整/.test(cells.slice(3).join(' '))) continue;
    const dm = cells[1].match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const idm = (cells[2] || '').match(/^([A-Za-z0-9][A-Za-z0-9._\-/]*[A-Za-z0-9])$/);
    if (!dm || !idm) continue;
    const ts = Date.UTC(+dm[1], +dm[2] - 1, +dm[3]);
    if (!Number.isFinite(ts) || ts > nowTs) continue;
    out.push({ model: idm[1], ts, datePrecision: 'day' });
  }
  const byModel = new Map();
  for (const e of out) { const prev = byModel.get(e.model); if (!prev || e.ts < prev.ts) byModel.set(e.model, e); }
  return [...byModel.values()];
}

function parseSiliconFlowNotes(html, nowTs) {
  if (typeof html !== 'string') throw new Error('响应不是 HTML');
  const start = html.indexOf('<div class="prose">');
  const end = html.indexOf('</article>', start);
  if (start < 0 || end < 0) throw new Error('公告结构无法识别');
  const content = html.slice(start, end);
  const blocks = [...content.matchAll(/<div\b[^>]*>\s*(\d{4})\.(\d{1,2})\.(\d{1,2})\s*<\/div>/g)];
  if (!blocks.length) throw new Error('公告结构无法识别');
  const entries = new Map();
  for (let i = 0; i < blocks.length; i++) {
    const date = blocks[i];
    const ts = validDay(+date[1], +date[2], +date[3]);
    if (ts == null || ts > nowTs) continue;
    const block = content.slice(date.index + date[0].length, blocks[i + 1]?.index ?? content.length);
    const title = block.match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/)?.[1].replace(/<[^>]+>/g, ' ') || '';
    if (!/【新模型上线】/.test(title)) continue;
    for (const code of block.matchAll(/<code\b[^>]*>([\s\S]*?)<\/code>/g)) {
      const model = code[1].replace(/<[^>]+>/g, '').trim();
      if (!/^(?:[A-Za-z0-9_.-]+\/){1,2}[A-Za-z0-9_.-]+$/.test(model)) continue;
      if (/embedding|rerank|flux|stable-diffusion|video|speech/i.test(model)) continue;
      const prior = entries.get(model);
      if (!prior || ts < prior.ts) entries.set(model, { model, ts, datePrecision: 'day' });
    }
  }
  return [...entries.values()];
}

function parseOrcaBlog(html, nowTs) {
  if (typeof html !== 'string') throw new Error('响应不是 HTML');
  const article = html.match(/<article\b[^>]*class="blog-article"[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  if (!article) throw new Error('公告结构无法识别');
  const linkedAnnouncement = article.match(/As of \d{1,2} [A-Za-z]+ \d{4} the model is\s*<a\b[^>]*href="https:\/\/www\.orcarouter\.ai\/models\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.:-]+)"[^>]*>[\s\S]*?<\/a>/i);
  if (!linkedAnnouncement) throw new Error('公告结构无法识别');
  const text = linkedAnnouncement[0].replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const announcement = text.match(/As of (\d{1,2}) ([A-Za-z]+) (\d{4}) the model is served on OrcaRouter's free tier/i);
  if (!announcement) throw new Error('公告结构无法识别');
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const month = months.indexOf(announcement[2].toLowerCase()) + 1;
  const ts = month ? validDay(+announcement[3], month, +announcement[1]) : null;
  if (ts == null) throw new Error('公告结构无法识别');
  return ts > nowTs ? [] : [{ model: linkedAnnouncement[1], ts, datePrecision: 'day' }];
}

function parseBaiDetail(html, nowTs) {
  if (typeof html !== 'string') throw new Error('响应不是 HTML');
  const overview = html.match(/<h2\b[^>]*id="overview"[^>]*>[\s\S]*?<\/h2>\s*<p>([\s\S]*?)<\/p>/i)?.[1];
  const model = overview && overview.match(/Available through the API as\s*<code>([a-z0-9._-]+)<\/code>/i)?.[1];
  const date = overview && overview.match(/announced on ([A-Za-z]+) (\d{1,2}), (\d{4})/i);
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const ts = date ? validDay(+date[3], months.indexOf(date[1].toLowerCase()) + 1, +date[2]) : null;
  if (!model || ts == null) throw new Error('公告结构无法识别');
  return ts > nowTs ? [] : [{ model, ts, datePrecision: 'day' }];
}

function parseTokenRouterBlog(html, nowTs) {
  if (typeof html !== 'string') throw new Error('响应不是 HTML');
  const article = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  const text = article?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const model = text && text.match(/model identifier\s+([a-z0-9_.-]+\/[a-z0-9_.-]+)/i)?.[1];
  if (!model || !/TokenRouter is making a self-hosted endpoint for the model available on day 0/i.test(text)) throw new Error('公告结构无法识别');
  let published;
  for (const block of html.matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(block[1]);
      if (data['@type'] === 'BlogPosting') published = data.datePublished;
    } catch (_) { /* Non-article metadata is not a date source. */ }
  }
  const date = typeof published === 'string' && published.match(/^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
  const ts = date ? validDay(+date[1], +date[2], +date[3]) : null;
  if (ts == null) throw new Error('公告结构无法识别');
  return ts > nowTs ? [] : [{ model, ts, datePrecision: 'day' }];
}

function resolveSource(p) {
  if (FEEDS[p.name]) return { ...FEEDS[p.name], headers: {} };
  const publicURLs = {
    huggingface: 'https://router.huggingface.co/v1/models',
    modelscope: 'https://api-inference.modelscope.cn/v1/models',
    nvidia: 'https://integrate.api.nvidia.com/v1/models',
  };
  if (publicURLs[p.name]) return { sourceURL: publicURLs[p.name], headers: {}, dateVerified: false };
  if (!p.baseURL) return { blocked: '缺少供应商 API 地址' };
  let url;
  try { url = new URL(p.baseURL.replace(/\/+$/, '') + '/models'); } catch (_) { return { blocked: '供应商 API 地址无效' }; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return { blocked: '供应商 API 地址无效' };
  if (p.type === 'oauth') return { sourceURL: url.href, blocked: '订阅渠道目录需要专用授权适配', status: 'needs_auth' };
  if (p.name === 'orcarouter') {
    url.pathname = '/api/pricing';
    return { sourceURL: url.href, headers: {}, dateVerified: false };
  }
  const key = p.keys?.[0] || p.apiKey;
  return { sourceURL: url.href, headers: key ? { Authorization: 'Bearer ' + key } : {}, dateVerified: false };
}

function fetchJSON(url, { headers = {}, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    let req;
    const timer = setTimeout(() => req?.destroy(new Error('请求超时')), 20000);
    const done = (err, body) => { clearTimeout(timer); err ? reject(err) : resolve(body); };
    req = (u.protocol === 'https:' ? https : http).request(u, { method: 'GET', headers }, res => {
      // 不自动跟随跳转，避免配置渠道凭据被发送到其他主机。
      if (res.statusCode !== 200) { res.resume(); return done(new Error('HTTP ' + res.statusCode)); }
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) req.destroy(new Error('响应超过 8MB'));
        else chunks.push(chunk);
      });
      res.on('error', () => done(new Error('响应连接中断')));
      res.on('aborted', () => done(new Error('响应连接中断')));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (raw) return done(null, text);
        try { done(null, JSON.parse(text)); }
        catch (_) { done(new Error('响应不是合法 JSON')); }
      });
    });
    req.on('error', e => done(new Error(e.message === '请求超时' || e.message === '响应超过 8MB' ? e.message : '供应商连接失败')));
    req.end();
  });
}

// AIHubMix 官方上新公告：/call/notc 返回 { data: { en: "<p>October 13:New model added: ...</p>..." } }
function parseAihubmixNotc(text) {
  const entries = [];
  let payload;
  try { payload = JSON.parse(text); } catch (_) { return entries; }
  const html = payload?.data?.en || payload?.data?.zh || '';
  if (!html) return entries;
  const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const MONTHS = { january:1, february:2, march:3, april:4, may:5, june:6, july:7, august:8, september:9, october:10, november:11, december:12 };
  // 按 <p> 分块
  const blocks = html.split('</p>').map(b => b.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (const block of blocks) {
    const m = block.match(/^([A-Z][a-z]+)\s+(\d{1,2}):\s*(.*)/);
    if (!m) continue;
    const month = MONTHS[m[1].toLowerCase()];
    const day = parseInt(m[2], 10);
    if (!month || !day || day < 1 || day > 31) continue;
    if (!/new model added|added model/i.test(m[3])) continue;
    const rest = m[3].replace(/^.*?(?:new model added|added model)\s*:?\s*/i, '');
    const ids = rest.replace(/\.\s*$/, '').split(/[,，、;；\s]+/).map(s => s.replace(/\s*\(.*$/, '').trim()).filter(Boolean);
    const year = month <= new Date().getUTCMonth() + 1 ? new Date().getUTCFullYear() : new Date().getUTCFullYear() - 1;
    const ts = Date.UTC(year, month - 1, day);
    if (ts > Date.now()) continue;
    for (const id of ids) {
      if (id && /[a-z0-9]/i.test(id)) entries.push({ model: id, ts, datePrecision: 'day' });
    }
  }
  return entries;
}

// 通用公告解析器：从官方 News/Blog/Changelog 的服务器端文本中提取「模型名 + 发布日期」。
// 多数 SPA 页面服务器端拿不到文章正文，会如实返回空（不误报）；能拿到静态内容的页面可提取。
function parseGenericModelAnnouncements(text) {
  const entries = [];
  const plain = String(text || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return entries;
  const MONTHS = { january:1, february:2, march:3, april:4, may:5, june:6, july:7, august:8, september:9, october:10, november:11, december:12 };
  const hits = [];
  // 格式1：Month Day, Year
  let re = /([A-Z][a-z]+)\s+(\d{1,2}),\s*(\d{4})/g;
  let m;
  while ((m = re.exec(plain))) {
    const month = MONTHS[m[1].toLowerCase()];
    const day = +m[2], year = +m[3];
    if (month && day >= 1 && day <= 31 && year >= 2020 && year <= new Date().getUTCFullYear() + 1) {
      hits.push({ idx: m.index, ts: Date.UTC(year, month - 1, day) });
    }
  }
  // 格式2：YYYY-MM-DD
  re = /(\d{4})-(\d{1,2})-(\d{1,2})/g;
  while ((m = re.exec(plain))) {
    const year = +m[1], month = +m[2], day = +m[3];
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 2020 && year <= new Date().getUTCFullYear() + 1) {
      hits.push({ idx: m.index, ts: Date.UTC(year, month - 1, day) });
    }
  }
  if (!hits.length) return entries;
  for (const h of hits) {
    if (h.ts > Date.now()) continue;
    const around = plain.slice(Math.max(0, h.idx - 250), h.idx + 250).toLowerCase();
    if (!/model|新模型|发布|上线|available|announc|introduc|released|推出|新增|launch/i.test(around)) continue;
    // 找模型 ID：优先 vendor/model 形式，其次 "model: xxx" 或 "模型 xxx"
    const modelMatch = plain.slice(Math.max(0, h.idx - 250), h.idx + 250).match(/\b([a-z0-9][a-z0-9_.-]{1,80})\/([a-z0-9][a-z0-9_.:-]{1,120})\b/i)
      || plain.slice(Math.max(0, h.idx - 250), h.idx + 250).match(/(?:model|模型)\s*[:\-]?\s*[`"']?\s*([a-z0-9][a-z0-9_.-]{2,80})\b/i);
    if (!modelMatch) continue;
    const model = modelMatch[1].includes('/') ? modelMatch[1] + '/' + modelMatch[2] : modelMatch[1];
    const clean = model.replace(/^models\//, '').replace(/[`"'.,;:]+$/g, '');
    if (clean && !entries.some(e => e.model === clean && e.ts === h.ts)) {
      entries.push({ model: clean, ts: h.ts, datePrecision: 'day' });
    }
  }
  return entries;
}

function createLaunchFeed({ now = () => Date.now(), fetchJSON: getJSON = fetchJSON } = {}) {
  const caches = new Map();
  const pending = new Map();
  async function read(p, source) {
    const key = crypto.createHash('sha256').update(JSON.stringify([p.name, source.sourceURL, source.headers, p.name === 'bai' ? (p.models || []).map(m => m.id).sort() : null])).digest('hex');
    const previous = caches.get(p.name);
    const cached = previous?.key === key ? previous : null;
    if (cached && now() - cached.attemptedAt < (cached.error ? 30000 : 300000)) return cached;
    if (pending.has(key)) return pending.get(key);
    const task = Promise.resolve().then(async () => {
      let result;
      try {
        let parsed;
        if (source.load) parsed = await source.load(getJSON, now(), p);
        else {
          const body = await getJSON(source.sourceURL, { headers: source.headers, raw: source.kind === 'text' || source.kind === 'html' });
          parsed = source.kind === 'text' || source.kind === 'html'
            ? { entries: source.parseText(body, now()), total: null, unknownDateCount: null }
            : parseRows(body, p.name, now());
        }
        if (parsed.partial && cached?.entries) {
          const failedURLs = new Set((parsed.notes || []).filter(n => n.status === 'error').map(n => n.sourceURL));
          parsed.entries.push(...cached.entries.filter(e => failedURLs.has(e.sourceURL)));
        }
        result = { ...parsed, key, error: parsed.partial ? '部分详情页获取失败' : null, checkedAt: parsed.partial ? cached?.checkedAt ?? null : now(), attemptedAt: now() };
      } catch (e) {
        const msg = /^(HTTP \d{3}|请求超时|响应超过 8MB|响应不是合法 JSON|响应不是 Markdown|响应不是 HTML|公告结构无法识别|响应连接中断|供应商连接失败|响应格式异常（缺模型数组）)$/.test(e.message) ? e.message : '官方目录获取失败';
        result = { key, entries: cached?.entries ?? null, total: cached?.total ?? null, unknownDateCount: cached?.unknownDateCount ?? null, checkedAt: cached?.checkedAt ?? null, attemptedAt: now(), error: msg };
      }
      caches.set(p.name, result);
      return result;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  async function get(providers, { days = 7 } = {}) {
    const ps = (providers || []).filter(Boolean);
    const rows = new Array(ps.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, ps.length) }, async () => {
      for (;;) {
        const i = cursor++;
        if (i >= ps.length) return;
        const p = ps[i], source = resolveSource(p);
        if (p.enabled === false || source.blocked) {
          rows[i] = { p, source, status: p.enabled === false ? 'disabled' : source.status || 'error', error: source.blocked || null };
        } else rows[i] = { p, source, result: await read(p, source) };
      }
    }));
    const generated = now(), cutoff = generated - days * 86400000;
    const launchProviders = [], newModels = [], directoryModels = [];
    for (const row of rows) {
      const { p, source, result: r } = row;
      const entries = (r?.entries || []).filter(e => e.ts >= cutoff && e.ts <= generated);
      const status = row.status || (r.error ? (r.partial && !r.checkedAt ? 'partial' : r.entries ? 'stale' : 'error') : r.unknownDateCount > 0 && !r.entries.length ? 'unknown_date' : 'ok');
      launchProviders.push({ provider: p.name, displayName: p.displayName || p.name, status,
        checkedAt: r?.checkedAt != null ? new Date(r.checkedAt).toISOString() : null,
        lastAttemptAt: r?.attemptedAt != null ? new Date(r.attemptedAt).toISOString() : null,
        error: row.error || r?.error || null, count: entries.length, total: r?.total ?? null,
        unknownDateCount: r?.unknownDateCount ?? null, dateVerified: source.dateVerified === true,
        sourceURL: source.sourceURL || null, coverageNote: r?.coverageNote || source.coverageNote || null,
        dateBasis: source.dateBasis || null,
        dateStatus: source.dateStatus || (source.dateVerified ? 'verified' : 'unknown'),
        dateNote: source.dateNote || (source.kind === 'text' || source.kind === 'html' ? '官方发布公告日期（日精度）' : source.dateVerified ? '官方定义：加入该供应商的时间' : '供应商自有目录 created 字段；实际上线语义待核实') });
      for (const e of entries) {
        (source.dateVerified ? newModels : directoryModels).push({ provider: p.name, displayName: p.displayName || p.name,
          model: e.model, ts: e.ts, createdAt: new Date(e.ts).toISOString(), publishTime: e.publishTime,
          launchedAt: source.dateVerified ? new Date(e.ts).toISOString() : null,
          datePrecision: e.datePrecision || (source.dateVerified ? 'second' : null), dateBasis: source.dateBasis || null,
          dateStatus: e.dateStatus || source.dateStatus || (source.dateVerified ? 'verified' : 'unknown'),
          dateNote: e.dateNote || source.dateNote || null, sourceURL: e.sourceURL || source.sourceURL });
      }
    }
    newModels.sort((a, b) => b.ts - a.ts);
    directoryModels.sort((a, b) => b.ts - a.ts);
    return { newModels, directoryModels, launchProviders, launchCheckedAt: new Date(generated).toISOString() };
  }
  return { get, parseEntries: (provider, body) => body === undefined ? FEEDS.openrouter.parse(provider) : parseRows(body, provider).entries };
}
module.exports = { createLaunchFeed, FEEDS, resolveSource };
