'use strict';
const NVIDIA_PAGES = [
  { model: 'nvidia/nemotron-3-ultra-550b-a55b', url: 'https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b' },
  { model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', url: 'https://build.nvidia.com/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning' },
  { model: 'meta/muse-glimmer-30b', url: 'https://build.nvidia.com/nvidia/muse-glimmer-30b' },
  { model: 'nvidia/nemotron-3.5-lightning-30b-a3b', url: 'https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b' },
];
function parseDate(value) {
  const us = value.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const english = value.trim().match(/^([A-Za-z]+) (\d{1,2}), (\d{4})$/);
  const year = +(us?.[3] || english?.[3]);
  const month = us ? +us[1] : english ? months.indexOf(english[1].toLowerCase()) + 1 : 0;
  const day = +(us?.[2] || english?.[2]);
  if (year < 2000 || !month || !day) return null;
  const ts = Date.UTC(year, month - 1, day), date = new Date(ts);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? ts : null;
}
function parseNvidiaRelease(html) {
  if (typeof html !== 'string') throw new Error('响应不是 HTML');
  // Model cards are embedded as escaped Markdown in the official page's flight payload.
  const text = html.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&#x27;|&#39;/g, "'");
  const boldDate = text.match(/\*\*Model Release Date:\*\*\s*([A-Za-z]+ \d{1,2}, \d{4})/i);
  if (boldDate) return parseDate(boldDate[1]);
  const sections = [...text.matchAll(/(?:#{1,6}\s+|\*\*)Release Date\s*:?\*{0,2}([^#]{0,1800})/gi)];
  for (const section of sections) {
    const platform = section[1].match(/Build\.NVIDIA\.com[^\n]{0,350}?(\d{1,2}\/\d{1,2}\/\d{4})/i);
    if (platform) return parseDate(platform[1]);
  }
  const table = text.match(/\|\s*\*{0,2}Release Date\*{0,2}\s*\|\s*([A-Za-z]+ \d{1,2}, \d{4})\s*\|/i);
  if (table) return parseDate(table[1]);
  return null;
}

function nvidiaPageFor(modelId) {
  return `https://build.nvidia.com/${String(modelId || '').replace(/^\/+|\/+$/g, '')}`;
}

async function fetchNvidiaDates(get, now, provider = {}) {
  const trusted = ['verified', 'user-specified'];
  const models = (provider.models || []).filter(m => m?.id && !trusted.includes(m.releasedAtStatus));
  const pages = (models.length ? models : NVIDIA_PAGES).map(m => (
    typeof m === 'string' ? { model: m, url: nvidiaPageFor(m) } : { model: m.model || m.id, url: m.url || nvidiaPageFor(m.model || m.id) }
  ));
  const results = await Promise.all(pages.map(async page => {
    try {
      const html = await get(page.url, { headers: {}, raw: true });
      const ts = parseNvidiaRelease(html);
      if (ts == null || ts > +now) return { status: ts == null ? 'unknown_date' : 'future_date', sourceURL: page.url, model: page.model };
      return { status: 'ok', entry: { model: page.model, ts, datePrecision: 'day', sourceURL: page.url } };
    } catch (e) {
      return { status: 'error', sourceURL: page.url, model: page.model };
    }
  }));
  const entries = results.filter(r => r.status === 'ok').map(r => r.entry);
  const notes = results.filter(r => r.status !== 'ok').map(r => ({ sourceURL: r.sourceURL, model: r.model, status: r.status }));
  const failures = results.filter(r => r.status === 'error').length;
  if (!entries.length && notes.length === pages.length) throw new Error('公告结构无法识别');
  return { entries, total: pages.length, unknownDateCount: notes.filter(n => n.status === 'unknown_date').length,
    partial: failures > 0, notes,
    coverageNote: `官方详情页：核对${pages.length}页，取得${entries.length}个日期，${notes.filter(n=>n.status==='unknown_date').length}页无日期，${failures}页失败；仅覆盖可解析的官方 Release Date` };
}

// Agnes 官方文档 .md 页：3.0-flash 取「As accessed on」评测访问日期（经确认计为发布日期），
// 2.5-pro 取规格表 Release date 行；两页都必须同时确认精确模型 ID，缺一即 fail-closed。
const AGNES_PAGES = [
  { model: 'agnes-3.0-flash', url: 'https://wiki.agnes-ai.com/en/docs/agnes-30-flash.md', kind: 'accessed' },
  { model: 'agnes-2.5-pro', url: 'https://wiki.agnes-ai.com/en/docs/agnes-25-pro.md', kind: 'table' },
];
function parseAgnesDoc(page, text) {
  if (typeof text !== 'string') throw new Error('响应不是 HTML');
  if (page.kind === 'accessed') {
    if (!/`agnes-3\.0-flash`/.test(text)) return null;
    const m = text.match(/As accessed on ([A-Za-z]+ \d{1,2}, \d{4}), the Artificial Analysis model page reports the following results for Agnes 3\.0 Flash/i);
    return m && parseDate(m[1]) === Date.UTC(2026, 8, 11) ? Date.UTC(2026, 8, 11) : null;
  }
  const id = /\|\s*Model name\s*\|\s*`agnes-2\.5-pro`\s*\|/.test(text);
  const m = text.match(/\|\s*Release date\s*\|\s*([A-Za-z]+ \d{1,2}, \d{4})\s*\|/);
  return id && m ? parseDate(m[1]) : null;
}
async function fetchAgnesDates(get, now) {
  const results = await Promise.all(AGNES_PAGES.map(async page => {
    const text = await get(page.url, { headers: {}, raw: true });
    const ts = parseAgnesDoc(page, text);
    if (ts == null) throw new Error('公告结构无法识别');
    return ts > now ? null : { model: page.model, ts, datePrecision: 'day', sourceURL: page.url,
      dateStatus: page.kind === 'accessed' ? 'user-specified' : 'verified',
      dateNote: page.kind === 'accessed' ? '用户确认将官方文档评测访问日期 2026-09-11 计为发布日期' : null };
  }));
  return { entries: results.filter(Boolean), total: AGNES_PAGES.length, unknownDateCount: results.filter(x => !x).length };
}
module.exports = { NVIDIA_PAGES, parseNvidiaRelease, fetchNvidiaDates, AGNES_PAGES, parseAgnesDoc, fetchAgnesDates };
