'use strict';

// ---- 活动中心 ----
let PROMOTIONS = { items: [], total: 0, activeCount: 0, freeCount: 0, discountCount: 0, manualCount: 0, endedCount: 0 };

function readPromoFilter() {
  return $('#promo_filter')?.value || 'active';
}

function readPromoSearch() {
  return ($('#promo_q')?.value || '').trim().toLowerCase();
}

function readPromoProvider() {
  return $('#promo_provider')?.value || '';
}

// 供应商筛选下拉：选项来自当前活动列表（自动 + 人工），与状态/模型名称筛选互相独立。
function renderPromoProviderOptions() {
  const sel = $('#promo_provider');
  if (!sel) return;
  const current = sel.value;
  const providers = [...new Set(PROMOTIONS.items.map((item) => item.provider).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  sel.innerHTML = '<option value="">全部供应商</option>' + providers.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
  if (current && providers.includes(current)) sel.value = current;
}

function formatPromoDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function formatPromoTime(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function promoTypeBadge(item) {
  if (item.kind === 'manual') return '<span class="ok" title="人工录入活动">手</span>';
  if (item.type === 'free') return '<span class="ok" style="font-weight:700" title="供应商限时免费（API 0 计费）">⚡ FREE</span>';
  if (item.type === 'discount') return `<span class="warn" title="供应商限时折扣">-${esc(item.discountPct ?? '')}%</span>`;
  return '<span class="faint" title="历史活动">END</span>';
}

function promoStatusBadge(item) {
  const map = {
    active: '<span class="ok" style="font-weight:700">进行中</span>',
    upcoming: '<span class="warn">即将开始</span>',
    expired: '<span class="bad">已过期待恢复</span>',
    ended: '<span class="faint">已结束</span>',
  };
  return map[item.status] || '<span class="faint">—</span>';
}

function promoSourceLink(item) {
  const url = String(item.sourceURL || '');
  if (!/^https?:\/\//i.test(url)) return '';
  return ` · <a class="faint" href="${esc(url)}" target="_blank" rel="noopener noreferrer">来源 ↗</a>`;
}

function renderPromotions() {
  const filter = readPromoFilter();
  const q = readPromoSearch();
  const provider = readPromoProvider();
  const rows = PROMOTIONS.items.filter((item) => {
    if (filter === 'active') return item.status === 'active' || item.status === 'expired';
    if (filter === 'free') return item.type === 'free' && (item.status === 'active' || item.status === 'expired');
    if (filter === 'discount') return item.type === 'discount' && (item.status === 'active' || item.status === 'expired');
    if (filter === 'manual') return item.kind === 'manual';
    if (filter === 'ended') return item.status === 'ended';
    return true;
  }).filter((item) => {
    // 独立筛选：模型名称（匹配模型 ID 或限定写法，不合并到状态/供应商条件）
    if (q && !(item.model || '').toLowerCase().includes(q) && !(item.qualified || '').toLowerCase().includes(q)) return false;
    // 独立筛选：供应商名称
    if (provider && item.provider !== provider) return false;
    return true;
  });
  $('#promo_active').textContent = PROMOTIONS.activeCount || 0;
  $('#promo_free').textContent = PROMOTIONS.freeCount || 0;
  $('#promo_discount').textContent = PROMOTIONS.discountCount || 0;
  $('#promo_manual').textContent = PROMOTIONS.manualCount || 0;
  $('#promo_ended').textContent = PROMOTIONS.endedCount || 0;

  const list = $('#promotions');
  if (!rows.length) {
    list.innerHTML = '<p class="muted" style="padding:18px; text-align:center">暂无符合条件的活动。</p>';
    return;
  }
  list.innerHTML = rows.map((item) => {
    const isManual = item.kind === 'manual';
    let priceCell;
    if (item.kind === 'auto' && (item.priceIn != null || item.priceOut != null)) {
      priceCell = `<span class="mono">${item.priceIn ?? '—'}/${item.priceOut ?? '—'}</span> <span class="faint" style="font-size:11px">$/M</span>`;
    } else {
      const parts = [];
      if (item.discountPct != null) parts.push(`<span class="mono">${esc(item.discountPct)}% off</span>`);
      if (item.priceNote) parts.push(`<span class="faint" title="${esc(item.priceNote)}">${esc(item.priceNote)}</span>`);
      priceCell = parts.length ? parts.join(' ') : '<span class="faint">价格未公开</span>';
    }
    const modelCell = isManual
      ? (item.qualified ? `<span class="mono">${esc(item.qualified)}</span>` : '<span class="faint">未关联模型</span>')
      : `<span class="mono">${esc(item.qualified)}</span>`;
    // 供应商明显标识：彩色徽章展示，未关联供应商的人工活动显示弱化占位
    const providerBadge = item.provider
      ? `<span class="promo-provider" title="供应商 ${esc(item.provider)}">${esc(item.displayName || item.provider)}</span>`
      : '<span class="faint">未关联供应商</span>';
    const actions = isManual
      ? `<button type="button" class="ghost sm" data-action="promo-toggle" data-promo-id="${esc(item.id)}" data-promo-enabled="${item.enabled}" title="${item.enabled ? '停用' : '启用'}">${item.enabled ? '停用' : '启用'}</button>
         <button type="button" class="danger sm" data-action="promo-delete" data-promo-id="${esc(item.id)}" data-promo-title="${esc(item.title)}">删除</button>`
      : (item.model ? `<button type="button" class="ghost sm" data-action="promo-goto-model" data-provider="${esc(item.provider)}" data-model="${esc(item.model)}">模型库 →</button>` : '');
    const timeCell = item.status === 'active'
      ? (item.endAt ? `<span class="warn">${formatPromoTime(item.endAt)} 结束</span>` : '<span class="faint">结束时间未知</span>')
      : item.status === 'upcoming'
        ? `<span class="faint">${formatPromoTime(item.startAt)} 开始</span>`
        : item.status === 'ended'
          ? `<span class="faint">${formatPromoTime(item.endAt || item.promoEndedAt)} 结束</span>`
          : '<span class="faint">—</span>';
    return `<div style="display:flex; align-items:center; gap:12px; border:1px solid var(--line); border-radius:8px; padding:12px 14px; flex-wrap:wrap;">
      <div style="flex:0 0 auto;">${promoTypeBadge(item)}</div>
      <div style="flex:1 1 240px; min-width:200px;">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:4px;">${providerBadge}</div>
        <div style="font-size:14px; font-weight:600;">${esc(item.title)}</div>
        <div style="margin-top:3px;">${modelCell}</div>
        ${item.description ? `<div class="faint" style="font-size:12px; margin-top:3px; max-width:420px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap" title="${esc(item.description)}">${esc(item.description)}</div>` : ''}
      </div>
      <div style="flex:0 0 auto; min-width:110px;">${priceCell}</div>
      <div style="flex:0 0 auto; min-width:150px;">${promoStatusBadge(item)}<div class="faint" style="font-size:11px; margin-top:2px;">${timeCell}</div></div>
      <div style="flex:0 0 auto; font-size:11px;">${item.releasedAt ? `<span class="faint">上架 ${formatPromoDate(item.releasedAt)}</span>` : ''}${promoSourceLink(item)}</div>
      <div style="flex:0 0 auto; display:flex; gap:6px;">${actions}</div>
    </div>`;
  }).join('');
}

async function loadPromotions(opts = {}) {
  const { silent = false } = opts;
  const r = await api('/admin/api/promotions');
  if (!r || r.error) {
    if (!silent) toast(r?.error || '加载失败', false);
    return false;
  }
  PROMOTIONS = r;
  const upd = $('#promo_updated');
  if (upd) {
    const t = new Date(r.generatedAt || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
    upd.textContent = `自动更新 ${t}`;
  }
  renderPromoProviderOptions();
  renderPromotions();
  return true;
}

function openPromoAdd() {
  $('#p_title').value = '';
  $('#p_type').value = 'free';
  $('#p_provider').value = '';
  $('#p_model').value = '';
  $('#p_discount').value = '';
  $('#p_start').value = '';
  $('#p_end').value = '';
  $('#p_source').value = '';
  $('#p_description').value = '';
  $('#p_enabled').checked = true;
  $('#dlgPromo').showModal();
}

async function savePromo() {
  const title = $('#p_title').value.trim();
  if (!title) return toast('活动标题必填', false);
  const promo = {
    title,
    type: $('#p_type').value,
    provider: $('#p_provider').value.trim() || null,
    model: $('#p_model').value.trim() || null,
    discountPct: $('#p_discount').value !== '' ? Number($('#p_discount').value) : null,
    startAt: $('#p_start').value ? new Date($('#p_start').value).toISOString() : null,
    endAt: $('#p_end').value ? new Date($('#p_end').value).toISOString() : null,
    sourceURL: $('#p_source').value.trim() || null,
    description: $('#p_description').value.trim() || null,
    enabled: $('#p_enabled').checked,
  };
  if (promo.startAt && promo.endAt && promo.startAt > promo.endAt) return toast('开始时间不能晚于结束时间', false);
  try {
    const r = await api('/admin/api/promotions', { method: 'POST', body: JSON.stringify({ promotion: promo }) });
    assertMutationOk(r, '保存活动');
    toast('人工活动已保存', true);
    $('#dlgPromo').close();
    await loadPromotions();
  } catch (e) { handleUiError(e); }
}

async function deletePromo(id, title) {
  if (!confirm(`确认删除人工活动「${title}」？`)) return;
  try {
    const r = await api(`/admin/api/promotions/delete/${encodeURIComponent(id)}`, { method: 'POST' });
    assertMutationOk(r, '删除活动');
    toast('人工活动已删除', true);
    await loadPromotions();
  } catch (e) { handleUiError(e); }
}

async function togglePromo(id, enabled) {
  try {
    const r = await api(`/admin/api/promotions/toggle/${encodeURIComponent(id)}`, { method: 'POST' });
    assertMutationOk(r, '切换活动状态');
    toast(enabled ? '活动已启用' : '活动已停用', true);
    await loadPromotions();
  } catch (e) { handleUiError(e); }
}

function gotoPromoModel(provider, model) {
  if ($('#cat_q')) {
    $('#cat_q').value = model;
    $('#cat_recent').checked = false;
    $('#cat_prov').value = provider || '';
    CATALOG_PAGE = 1;
  }
  switchPage('models');
}

// ---- 活动中心实时同步：30s 自动轮询（页面隐藏时暂停，切走时停止） ----
let promoPollTimer = null;
let promoPollGeneration = 0;

function schedulePromoPoll(delay = 30000) {
  clearTimeout(promoPollTimer);
  if (document.hidden) return;
  const generation = ++promoPollGeneration;
  promoPollTimer = setTimeout(() => runPromoPoll(generation), delay);
}

async function runPromoPoll(generation) {
  if (document.hidden || generation !== promoPollGeneration) return;
  try {
    await loadPromotions({ silent: true });
  } catch (_) { /* 轮询失败静默，下轮重试 */ }
  schedulePromoPoll();
}

function stopPromoPoll() {
  promoPollGeneration++;
  clearTimeout(promoPollTimer);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    promoPollGeneration++;
    clearTimeout(promoPollTimer);
  } else if ($('#page-promotions')?.classList.contains('active')) {
    schedulePromoPoll(0);
  }
});