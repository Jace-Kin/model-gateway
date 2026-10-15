'use strict';

// ---- 模型库 ----
let CATALOG = [];
let CATALOG_PAGE = 1;
const CATALOG_PAGE_SIZE = 100;
let SNAPSHOT_AGE = {};

function readCatalogFilters() {
  return {
    q: $('#cat_q').value || '',
    provider: $('#cat_prov').value || '',
    type: $('#cat_type').value || '',
    free: $('#cat_free').checked,
    vision: $('#cat_vision').checked,
    recent: $('#cat_recent').checked,
  };
}

function reconcileCatalogFilters(previous) {
  const providers = new Set(CATALOG.map((model) => model.provider));
  $('#cat_q').value = previous.q;
  $('#cat_type').value = previous.type;
  $('#cat_free').checked = previous.free;
  $('#cat_vision').checked = previous.vision;
  $('#cat_recent').checked = previous.recent;
  $('#cat_prov').value = providers.has(previous.provider) ? previous.provider : '';
}

function applyCatalogFilterChange() {
  CATALOG_PAGE = 1;
  renderCatalog();
}
async function syncAllModels(btn) {
  if (btn) { btn.disabled = true; btn.textContent = '⟳ 同步中（全渠道刷新+信息补足，约 1 分钟）…'; }
  try {
    const r = await api('/admin/api/sync-all', { method: 'POST' });
    assertMutationOk(r, '同步模型');
    const m = r.models || {}, p = r.prices || {};
    toast(`同步完成：模型 新增 ${m.added || 0}/移除 ${m.removed || 0}（${m.okProviders || 0}/${m.total || 0} 家）；信息补足 定价 ${p.priced || 0}、上下文 ${p.ctxFilled || 0}、发布日期 ${p.dated || 0}（更新 ${p.updated || 0} 条）`, true);
    await loadCatalog();
  } finally { if (btn) { btn.disabled = false; btn.textContent = '🔄 同步模型'; } }
}
async function loadCatalog() {
  const previousFilters = readCatalogFilters();
  const r = await api('/admin/api/catalog');
  if (!r || r.error) return toast(r?.error || '加载失败', false);
  CATALOG = Array.isArray(r.items) ? r.items : [];
  $('#cat_count').textContent = `共 ${r.total || 0} 个模型`;
  if (r.dateAudit) $('#cat_count').title = `已核实 ${r.dateAudit.verified} · 用户指定 ${r.dateAudit.userSpecified} · 未核实 ${r.dateAudit.unknown} · 无日期 ${r.dateAudit.noDate} · 已隔离历史值 ${r.dateAudit.legacyIsolated}`;
  // 动态更新状态：显示上次加载时间，并记录本次加载的模型快照用于变化提示
  const now = new Date();
  const upd = $('#cat_updated');
  if (upd) {
    const t = now.toLocaleTimeString('zh-CN', { hour12: false });
    const added = CATALOG.filter(m => m.isNew).length;
    upd.textContent = `· 自动更新 ${t}` + (added ? ` · 近 7 天新增 ${added}` : '');
  }
  if (window.__lastCatalogSnapshot) {
    const prev = new Map(window.__lastCatalogSnapshot.map(m => [m.qualified, m]));
    const current = new Map(CATALOG.map(m => [m.qualified, m]));
    const newIds = [...current.keys()].filter(k => !prev.has(k));
    const removed = [...prev.keys()].filter(k => !current.has(k));
    const changed = [];
    for (const [k, m] of current) {
      const p = prev.get(k);
      if (p && (p.priceIn !== m.priceIn || p.priceOut !== m.priceOut || p.releasedAt !== m.releasedAt)) changed.push(k);
    }
    if (newIds.length || removed.length || changed.length) {
      toast(`模型动态更新：新增 ${newIds.length} · 下线 ${removed.length} · 价格/日期变化 ${changed.length}`, true);
    }
  }
  window.__lastCatalogSnapshot = CATALOG.map(m => ({ ...m }));
  const provs = [...new Set(CATALOG.map((model) => model.provider))];
  $('#cat_prov').innerHTML = '<option value="">全部供应商</option>' + provs.map((provider) => `<option value="${esc(provider)}">${esc(provider)}</option>`).join('');
  reconcileCatalogFilters(previousFilters);
  CATALOG_PAGE = 1;
  renderCatalog();
  // 链路页可视化编辑器依赖 CATALOG（追加下拉/别名 datalist）：目录到达后重渲染
  if (typeof VC_CHAINS === 'object' && Object.keys(VC_CHAINS).length) renderVisualChains();
  if (typeof VC_ALIASES !== 'undefined' && document.querySelector('#vc_aliases')) renderVisualAliases();
}
// 模型库动态更新：每 5 分钟自动刷新一次目录（仅当已加载过且无弹窗输入时）
setInterval(() => {
  if (typeof CATALOG !== 'undefined' && CATALOG.length && document.getElementById('page-models')?.classList.contains('active')) {
    loadCatalog().catch(() => {});
  }
}, 5 * 60 * 1000);
function catalogReleaseTime(value) {
  const ts = value ? Date.parse(value) : NaN;
  return Number.isFinite(ts) ? ts : -Infinity;
}
function compareCatalogRelease(a, b) {
  const at = catalogReleaseTime(a.releasedAt), bt = catalogReleaseTime(b.releasedAt);
  return (at === bt ? 0 : at > bt ? -1 : 1)
    || a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
}
function dateSourceLabel(m) {
  const basis = m.releasedAtSource || '来源不明';
  const labels = {
    supplier_publish_time: '供应商发布时间',
    availability_announcement_date: '官方可用性公告',
    supplier_directory_created: '供应商目录 created',
    user_specified: '用户指定',
    'legacy-unverified': '历史未核实值',
  };
  return labels[basis] || basis;
}
function dateStatusBadge(m) {
  if (m.releasedAtStatus === 'verified') return '<span class="ok" title="日期来自供应商官方详情页、官方目录或官方公告">已核实</span>';
  if (m.releasedAtStatus === 'user-specified') return '<span class="warn" title="日期按用户确认口径采用，来源与范围已在详情中标注">用户指定</span>';
  if (m.releasedAtStatus === 'unknown') return '<span class="faint" title="该日期没有可审计来源，不参与准确排序">未核实</span>';
  return '<span class="faint">待核实</span>';
}
function renderDateCell(m) {
  if (!m.releasedAt) return '<span class="faint">—</span>';
  const precision = m.datePrecision ? ` <span class="faint" style="font-size:11px">· ${esc(m.datePrecision)}</span>` : '';
  return `<span class="mono">${esc(m.releasedAt)}</span>${precision}`;
}
function renderCatalog() {
  const q = ($('#cat_q').value || '').toLowerCase();
  const prov = $('#cat_prov').value;
  const type = $('#cat_type').value;
  const freeOnly = $('#cat_free').checked;
  const visionOnly = $('#cat_vision').checked;
  const recentOnly = $('#cat_recent').checked;
  // 「最近上架」与看板同源：只采信官方上架记录（LAST.newModels），同步新增（isNew）不算
  const recentSet = new Set(((LAST || {}).newModels || []).map((e) => e.provider + '/' + e.model));
  $('#cat_recent_count').textContent = recentSet.size ? `（${recentSet.size}）` : '';
  const rows = CATALOG.filter((m) =>
    (!q || m.id.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q)) &&
    (!prov || m.provider === prov) &&
    (!type || m.type === type) &&
    (!freeOnly || m.free || m.freeTier) &&
    (!visionOnly || m.vision) &&
    (!recentOnly || recentSet.has(m.qualified)))
    .slice().sort(compareCatalogRelease);
  const totalRows = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalRows / CATALOG_PAGE_SIZE));
  if (CATALOG_PAGE > totalPages) CATALOG_PAGE = totalPages;
  const shown = rows.slice((CATALOG_PAGE - 1) * CATALOG_PAGE_SIZE, CATALOG_PAGE * CATALOG_PAGE_SIZE);
  const pager = totalPages > 1 ? '<div class="mono faint" style="margin:8px 0">共 ' + totalRows + ' 条 · 第 ' + CATALOG_PAGE + '/' + totalPages + ' 页 ' +
    '<button type="button" class="ghost sm" data-action="catalog-page" data-page="1" aria-label="第一页" ' + (CATALOG_PAGE <= 1 ? 'disabled' : '') + '>«</button>' +
    '<button type="button" class="ghost sm" data-action="catalog-page" data-page="prev" aria-label="上一页" ' + (CATALOG_PAGE <= 1 ? 'disabled' : '') + '>‹</button>' +
    '<button type="button" class="ghost sm" data-action="catalog-page" data-page="next" aria-label="下一页" ' + (CATALOG_PAGE >= totalPages ? 'disabled' : '') + '>›</button>' +
    '<button type="button" class="ghost sm" data-action="catalog-page" data-page="last" data-last-page="' + totalPages + '" aria-label="最后一页" ' + (CATALOG_PAGE >= totalPages ? 'disabled' : '') + '>»</button></div>' : '';
  const copyBtn = (value) => `<button type="button" class="ghost sm" data-action="copy-text" data-value="${esc(value)}" style="padding:1px 8px; margin-left:6px">复制</button>`;
  $('#cat_pager').innerHTML = pager;
    $('#catalog tbody').innerHTML = shown.map((m) => {
    // 裸 ID 是否同名多供应商（提示改用限定写法）
    const sameNameCount = CATALOG.filter((x) => x.id === m.id).length;
    const ambiguous = sameNameCount > 1;
    const promoBadge = m.promoFree ? '<span class="ok" style="font-weight:700" title="供应商限时免费（API 0 计费）">⚡ FREE</span>'
      : m.promoDiscount ? `<span class="warn" title="供应商限时折扣 ${m.promoDiscount}%">-${m.promoDiscount}%</span>` : '';
    // 价格来源徽标：官方数据/上游报价/估算
    const SRC_BADGE = {
      doc: '<span class="ok" title="价格来自供应商官方数据源">官</span>',
      arena: '<span class="ok" title="价格来自供应商官方数据源">官</span>',
      promo: '<span class="ok" title="价格来自供应商官方促销">官</span>',
      upstream: '<span class="warn" title="价格来自上游 API 实时报价">上</span>',
      'upstream-estimate': '<span class="warn" title="价格来自上游报价，非该渠道官方">上</span>',
      'third-party-estimate': '<span class="warn" title="价格为第三方数据估算，供应商未公开定价">估</span>',
      'hf-credits': '<span class="warn" title="HuggingFace 为 credits 按量计费，无公开 token 单价">估</span>',
      'nim-credits': '<span class="warn" title="NVIDIA NIM 为 credits 计费，未公开单价">估</span>',
      'ms-free-tier': '<span class="ok" title="官方确认（魔粒体系说明 · 2026-09）：API-Inference 免费提供，按次扣魔粒（轻量0.5/主流1/旗舰2 魔粒），魔粒每日发放不可购买，无按 token 计费">官</span>',
      'no-public-price': '<span class="faint" title="该供应商未公开 API 定价（需登录控制台查看或无按 token 计费）">无</span>',
    };
    const srcBadge = m.priceSource ? (SRC_BADGE[m.priceSource] || '') : '';
    const price = m.free ? '<span class="ok">free</span>'
      : m.promoFree ? '<span class="ok mono">0/0</span>'
      : (m.priceIn != null || m.priceOut != null)
      ? `<span class="mono">${m.priceIn ?? '—'}/${m.priceOut ?? '—'} ${srcBadge}</span>`
      : m.priceNote ? `<span class="faint" style="max-width:220px;display:inline-block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(m.priceNote)}">${srcBadge} ${esc(m.priceNote)}</span>`
      : srcBadge ? `<span class="faint">${srcBadge} 无公开价</span>` : '<span class="faint">—</span>';
    const relDate = renderDateCell(m);
    const rawReleaseUrl = String(m.releasedAtURL || '');
    const releaseUrl = /^https?:\/\//i.test(rawReleaseUrl) ? rawReleaseUrl : '';
    const newBadge = recentSet.has(m.qualified) ? '<span class="ok" style="font-weight:700; margin-left:6px" title="近 7 天已核实上架（与看板最近上架同源）">NEW</span>' : '';
    const staleBadge = m.staleSince ? ` <span class="warn" style="font-weight:700" title="上游目录已连续 ${m.missingSyncs} 次缺失该模型，可能已下线（默认不自动删除，可手动清理）">下线预警</span>` : '';
    return `<tr>
      <td class="mono">${esc(m.id)}${ambiguous ? ' <span class="warn" title="同名模型存在于多个供应商，裸 ID 归属第一个启用的供应商，建议用限定写法">⚠</span>' : ''}${newBadge}${staleBadge}${copyBtn(m.id)}</td></tool_param>
      <td class="mono faint">${esc(m.qualified)}${copyBtn(m.qualified)}</td>
      <td>${esc(m.displayName)}</td>
      <td>${relDate}</td>
      <td>${m.releasedAt
        ? `${dateStatusBadge(m)}<div class="faint" style="font-size:11px;margin-top:2px">${releaseUrl ? `<a class="faint" href="${esc(releaseUrl)}" target="_blank" rel="noopener noreferrer">${esc(dateSourceLabel(m))}</a>` : `<span class="faint">${esc(dateSourceLabel(m))}</span>`}</div>`
        : `<span class="faint">未核实</span>${m.unverifiedReleasedAt ? `<div class="faint" style="font-size:11px;margin-top:2px">历史值 ${esc(m.unverifiedReleasedAt)} 已隔离</div>` : ''}`}</td>
      <td class="mono faint">${esc(m.type)}</td>
      <td>${m.promoFree ? promoBadge : (m.free ? '<span class="ok">✓</span>' : promoBadge || '—')}</td>
      <td>${m.vision ? '<span class="ok">✓</span>' : '—'}</td>
      <td class="mono">${m.context ? fmtTokens(m.context) : '—'}</td>
      <td class="mono">${m.output ? fmtTokens(m.output) : '—'}</td>
      <td>${price}</td>
      <td class="mono faint" style="max-width:160px; overflow:hidden; text-overflow:ellipsis">${esc([m.promoText, ...(m.tags || [])].filter(Boolean).join(', '))}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="11" class="muted">无匹配模型</td></tr>';
}
