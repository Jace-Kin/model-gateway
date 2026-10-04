'use strict';
const BAI_SEED_URL = 'https://docs.b.ai/llmservice/models/kimi-k3';
const MAX_CONCURRENCY = 3;
const normalizeSlug = name => String(name || '').toLowerCase().replace(/[._]/g, '-').trim();
const plain = html => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
function extractOverviewFirstParagraph(html) {
  return html.match(/<h2\b[^>]*id="overview"[^>]*>[\s\S]*?<\/h2>\s*<p>([\s\S]*?)<\/p>/i)?.[1] || null;
}
function parseReleaseDate(paragraph) {
  if (!paragraph) return null;
  const m = plain(paragraph).match(/\b(?:announced|released)(?:\s+by\s+[A-Za-z0-9 .&'-]{1,80}?)?\s+on\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/i);
  if (!m) return null;
  const month = ['january','february','march','april','may','june','july','august','september','october','november','december'].indexOf(m[1].toLowerCase());
  const year = +m[3], day = +m[2], d = new Date(Date.UTC(year, month, day));
  if (year < 2000 || month < 0 || d.getUTCFullYear() !== year || d.getUTCMonth() !== month || d.getUTCDate() !== day) return null;
  return d.toISOString().slice(0, 10);
}
function extractModelLinks(html) {
  const links = new Set();
  for (const m of html.matchAll(/href="([^"]+)"/g)) {
    try {
      const url = new URL(m[1], BAI_SEED_URL);
      if (url.origin !== 'https://docs.b.ai' || !/^\/llmservice\/models\/[A-Za-z0-9._-]+\/?$/.test(url.pathname)) continue;
      links.add(url.origin + url.pathname.replace(/\/$/, ''));
    } catch (_) {}
  }
  return [...links];
}
async function fetchBaiDates(get, now, provider = {}) {
  const models = provider.models || [];
  const entries = [], notes = [];
  const seed = await get(BAI_SEED_URL, { headers: {}, raw: true });
  if (typeof seed !== 'string' || !extractOverviewFirstParagraph(seed)) throw new Error('公告结构无法识别');
  const links = extractModelLinks(seed);
  const targets = [...new Set([BAI_SEED_URL, ...links])].filter(url => url === BAI_SEED_URL || models.some(m => normalizeSlug(m.id) === normalizeSlug(url.split('/').pop())));
  let cursor = 0, unknownDateCount = 0, failures = 0;
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, targets.length) }, async () => {
    while (cursor < targets.length) {
      const url = targets[cursor++];
      try {
        const html = url === BAI_SEED_URL ? seed : await get(url, { headers: {}, raw: true });
        if (typeof html !== 'string') throw new Error('响应不是 HTML');
        const paragraph = extractOverviewFirstParagraph(html);
        if (!paragraph) throw new Error('公告结构无法识别');
        const explicit = paragraph.match(/(?:API as|model (?:ID|identifier)(?: is)?)\s*<code>([A-Za-z0-9._/-]+)<\/code>/i)?.[1];
        const slug = url.split('/').pop();
        const matches = models.filter(m => normalizeSlug(m.id) === normalizeSlug(slug));
        const model = explicit || (matches.length === 1 ? matches[0].id : null);
        const day = parseReleaseDate(paragraph);
        if (!day || !model) { unknownDateCount++; notes.push({ sourceURL: url, status: !day ? 'unknown_date' : 'ambiguous_identity' }); continue; }
        const ts = Date.parse(day + 'T00:00:00Z');
        if (ts > +now) { unknownDateCount++; notes.push({ sourceURL: url, status: 'future_date' }); continue; }
        entries.push({ model, ts, datePrecision: 'day', sourceURL: url });
      } catch (_) { failures++; notes.push({ sourceURL: url, status: 'error' }); }
    }
  }));
  entries.sort((a, b) => a.model.localeCompare(b.model));
  return { entries, total: targets.length, unknownDateCount, partial: failures > 0, notes,
    coverageNote: `侧栏自动发现：核对${targets.length}页，取得${entries.length}个日期，${unknownDateCount}页日期或身份未确认，${failures}页失败；仅覆盖可匹配的官方详情页` };
}
module.exports = { fetchBaiDates, parseReleaseDate, extractOverviewFirstParagraph, extractModelLinks, normalizeSlug, BAI_SEED_URL, MAX_CONCURRENCY };
