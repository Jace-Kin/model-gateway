'use strict';

// ---- 链路/别名/设置 ----
const VC_TASK_NAMES = { code_search: '代码搜索', architecture_analysis: '架构分析', content_writing: '内容写作', visual_task: '视觉任务', general: '通用', embedding: '向量（embeddings 端点）' };
// 默认路由摘要行（卡片列表样式与路由组一致）
function renderDefaultList() {
  const box = $('#def_list');
  if (!box) return;
  const activeGroup = (RG_LIST || []).find((g) => g.active);
  const aliasCount = VC_ALIASES.filter(([a, q]) => a && q).length;
  const chainRows = Object.entries(VC_CHAINS).map(([task, list]) => {
    const name = VC_TASK_NAMES[task] || task;
    return `<div style="display:flex; gap:10px; align-items:center; padding:6px 0; border-bottom:1px solid var(--line)">
      <strong class="route-summary">${esc(name)}</strong>
      <span class="mono faint" style="flex:1; font-size:12px">${list.length ? esc(list.slice(0, 5).join(' → ')) + (list.length > 5 ? ' → …' : '') : '<span class="faint">空链路</span>'}</span>
      <span class="mono faint" style="font-size:11px">${list.length} 个</span>
    </div>`;
  }).join('');
  box.innerHTML = `
    <div style="display:flex; align-items:center; gap:10px; padding:8px 0; border-bottom:1px solid var(--line); ${activeGroup ? '' : 'background:var(--active-bg); border-radius:6px; padding-left:8px'}">
      <span class="${activeGroup ? 'faint' : 'ok'}" style="font-size:15px">◆</span>
      <div style="flex:1">
        <div><strong>默认路由（任务链路）</strong>
          ${activeGroup ? '<span class="faint">已被路由组「' + esc(activeGroup.name) + '」接管（auto 请求走该组）</span>' : '<span class="ok" style="font-weight:700"> ● 当前生效</span>'}</div>
      </div>
      <span class="mono faint" style="font-size:11px">model: auto</span>
      <span class="faint" style="font-size:11px">详情点右上「编辑」</span>
    </div>
    ${chainRows}
    <div style="display:flex; gap:10px; align-items:center; padding:6px 0">
      <strong class="route-summary">模型别名</strong>
      <span class="mono faint" style="flex:1; font-size:12px">${aliasCount ? VC_ALIASES.filter(([a, q]) => a && q).map(([a, q]) => esc(a) + '→' + esc(q)).slice(0, 6).join('、') : '<span class="faint">暂无别名</span>'}${aliasCount > 6 ? ' …' : ''}</span>
      <span class="mono faint" style="font-size:11px">${aliasCount} 条</span>
    </div>`;
}
function openDefaultsDlg() {
  renderVisualChains();
  renderVisualAliases();
  switchDefaultsTab('chains');
  $('#dlgDefaults').showModal();
}
function switchDefaultsTab(tab) {
  const chainsActive = tab === 'chains';
  $('#defaults_chains').style.display = chainsActive ? 'block' : 'none';
  $('#defaults_alias').style.display = chainsActive ? 'none' : 'block';
  $('#tab_chains_btn').style.borderColor = chainsActive ? 'var(--mint)' : '';
  $('#tab_alias_btn').style.borderColor = chainsActive ? '' : 'var(--mint)';
  $('#tab_chains_btn').setAttribute('aria-selected', String(chainsActive));
  $('#tab_alias_btn').setAttribute('aria-selected', String(!chainsActive));
}
let VC_CHAINS = {};    // taskType → [qualifiedId...]
let VC_ALIASES = [];   // [alias, qualifiedId][]
async function saveChains() { return saveVisualChains(); }
function renderVisualChains() {
  // 每个任务类型一张卡：链内模型有序（qualifiedId 精确），可加模型（下拉搜索 CATALOG）
  $('#vc_chains').innerHTML = Object.entries(VC_CHAINS).map(([task, list]) => `
    <div style="border:1px solid var(--line); border-radius:6px; padding:10px; margin-bottom:10px">
      <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px">
        <strong>${esc(VC_TASK_NAMES[task] || task)}</strong>
        <span class="mono faint" style="font-size:11px">${esc(task)}</span>
        <span class="faint" style="font-size:11px">${list.length} 个</span>
      </div>
      <div id="vcl_${esc(task)}">
      ${list.map((qid, i) => `
        <div style="display:flex; gap:6px; align-items:center; padding:3px 0; border-bottom:1px dashed var(--line)">
          <span class="mono ok" style="width:20px">${i + 1}</span>
          <span class="mono" style="flex:1; font-size:12px">${esc(qid)}</span>
          <button type="button" class="ghost sm" data-action="vc-move" data-task="${esc(task)}" data-index="${i}" data-delta="-1" ${i === 0 ? 'disabled' : ''} title="上移" aria-label="上移 ${esc(qid)}">↑</button>
          <button type="button" class="ghost sm" data-action="vc-move" data-task="${esc(task)}" data-index="${i}" data-delta="1" ${i === list.length - 1 ? 'disabled' : ''} title="下移" aria-label="下移 ${esc(qid)}">↓</button>
          <button type="button" class="ghost sm" data-action="vc-remove" data-task="${esc(task)}" data-index="${i}" title="移出链路" aria-label="从 ${esc(VC_TASK_NAMES[task] || task)} 移出 ${esc(qid)}">✕</button>
        </div>`).join('') || '<div class="faint" style="font-size:12px">空链路——请求该任务类型时会无可路由模型</div>'}
      </div>
      <div style="display:flex; gap:6px; margin-top:8px; align-items:center">
        <select id="vcadd_${esc(task)}" class="mono" aria-label="为 ${esc(VC_TASK_NAMES[task] || task)} 追加模型" style="flex:1; font-size:12px">
          <option value="">选择要追加的模型…</option>
          ${vcModelOptions(task)}
        </select>
        <button type="button" class="ghost sm" data-action="vc-add" data-task="${esc(task)}">追加</button>
      </div>
    </div>`).join('');
}
function vcModelOptions(task) {
  const inChain = new Set(VC_CHAINS[task] || []);
  return (CATALOG || [])
    .filter((m) => m.type !== 'embedding' || task === 'embedding')
    .filter((m) => m.type === 'embedding' ? task === 'embedding' : task !== 'embedding')
    .filter((m) => !inChain.has(m.qualified))
    .slice(0, 500)
    .map((m) => `<option value="${esc(m.qualified)}">${esc(m.id)}${m.free ? ' (free)' : ''} · ${esc(m.provider)}</option>`)
    .join('');
}
function vcMove(task, i, d) {
  const list = VC_CHAINS[task], j = i + d;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  DEFAULTS_CHAINS_DIRTY = true;
  renderVisualChains();
}
function vcRemove(task, i) {
  VC_CHAINS[task].splice(i, 1);
  DEFAULTS_CHAINS_DIRTY = true;
  renderVisualChains();
}
function vcAdd(task) {
  const sel = document.querySelector('#vcadd_' + CSS.escape(task));
  const value = sel && sel.value;
  if (!value) return toast('先选择要追加的模型', false);
  VC_CHAINS[task].push(value);
  DEFAULTS_CHAINS_DIRTY = true;
  renderVisualChains();
}
async function saveVisualChains() {
  const result = await api('/admin/api/chains', { method: 'POST', body: JSON.stringify({ chains: VC_CHAINS }) });
  assertMutationOk(result, '保存链路');
  DEFAULTS_CHAINS_DIRTY = false;
  renderDefaultList();
  toast('链路已保存（热重载生效）');
}
function renderVisualAliases() {
  $('#vc_aliases').innerHTML = `
    <div style="display:flex; gap:6px; padding:2px 0; font-size:11px" class="faint"><span style="width:40%">别名（请求 model 填这个）</span><span style="flex:1">指向真实模型</span></div>
    ${VC_ALIASES.map(([a, q], i) => `
      <div style="display:flex; gap:6px; align-items:center; padding:3px 0">
        <input class="mono" id="vca_a_${i}" data-action="defaults-alias-input" value="${esc(a)}" aria-label="别名 ${i + 1}" style="width:40%; font-size:12px" placeholder="如 my-gpt">
        <span class="faint" aria-hidden="true">→</span>
        <input class="mono" id="vca_q_${i}" data-action="defaults-alias-input" value="${esc(q)}" list="vca_dl" aria-label="别名 ${i + 1} 指向的模型" style="flex:1; font-size:12px" placeholder="provider/model 或裸 ID">
        <button type="button" class="ghost sm" data-action="vc-delete-alias" data-index="${i}" aria-label="删除别名 ${esc(a || i + 1)}">✕</button>
      </div>`).join('') || '<div class="faint" style="font-size:12px">暂无别名</div>'}
    <datalist id="vca_dl">${(CATALOG || []).slice(0, 600).map((m) => `<option value="${esc(m.qualified)}">`).join('')}</datalist>`;
}
function addAliasRow() { vcSyncAliasInputs(); VC_ALIASES.push(['', '']); DEFAULTS_ALIASES_DIRTY = true; renderVisualAliases(); }
function vcDelAlias(i) { vcSyncAliasInputs(); VC_ALIASES.splice(i, 1); DEFAULTS_ALIASES_DIRTY = true; renderVisualAliases(); }
function vcSyncAliasInputs() {
  // 输入框内容 → 数据（编辑中途追加/删除行时不丢字）
  VC_ALIASES = VC_ALIASES.map(([a, q], i) => [
    (document.querySelector('#vca_a_' + i)?.value ?? a).trim(),
    (document.querySelector('#vca_q_' + i)?.value ?? q).trim(),
  ]);
}
async function saveVisualAliases() {
  vcSyncAliasInputs();
  const aliases = {};
  for (const [a, q] of VC_ALIASES) {
    if (!a && !q) continue;
    if (!a || !q) return toast('有别名行没填全（别名和指向都要填）', false);
    aliases[a] = q;
  }
  const result = await api('/admin/api/aliases', { method: 'POST', body: JSON.stringify({ aliases }) });
  assertMutationOk(result, '保存别名');
  VC_ALIASES = Object.entries(aliases);
  DEFAULTS_ALIASES_DIRTY = false;
  renderVisualAliases();
  renderDefaultList();
  toast('别名已保存（热重载生效）');
}

// ---- 自定义路由组 ----
let RG_LIST = [];          // 已存路由组
let RG_EDITING = null;     // 当前编辑组 id（null=新建）
let RG_PICKED = [];        // 已选模型 qualifiedId（顺序=优先级）
let RG_KEYS = {};          // 用户本次明确输入的真实 Key
let RG_KEYS_MASKED = {};   // 服务器返回的脱敏占位，仅展示
let RG_KEYS_TOUCHED = {};  // 供应商 → 用户是否编辑过该池（未动过的脱敏值不回传）
async function loadRouteGroups() {
  const r = await api('/admin/api/route-groups');
  if (!r || r.error) return $('#rg_list').textContent = r?.error || '加载失败';
  RG_LIST = r.groups || [];
  const activeGroup = r.activeGroup ? RG_LIST.find((g) => g.id === r.activeGroup) : null;
  // 顶部生效指示：当前 auto 请求（未指定模型）实际会走的路由
  $('#rg_status').innerHTML = activeGroup
    ? `<span class="ok" style="font-weight:700">● 当前生效：路由组「${esc(activeGroup.name)}」</span> <span class="faint" style="font-size:12px">auto 请求由该组接管 · group:xxx 仍可显式指定其他组</span>
       <button type="button" class="ghost sm" data-action="activate-route-group">停用，恢复默认任务链路</button>`
    : `<span class="ok" style="font-weight:700">● 当前生效：默认路由（任务链路）</span> <span class="faint" style="font-size:12px">未指定模型时按任务类型走下方任务链路；可在组卡片上点「设为启用」切换</span>`;
  if (!RG_LIST.length) { $('#rg_list').innerHTML = '<span class="faint">暂无路由组——点击右上角「＋ 新建路由组」圈定调用范围。</span>'; return; }
  $('#rg_list').innerHTML = RG_LIST.map((g) => `
    <div style="display:flex; align-items:center; gap:10px; padding:8px 0; border-bottom:1px solid var(--line); ${g.active ? 'background:var(--active-bg); border-radius:6px; padding-left:8px' : ''}">
      <span class="${g.active ? 'ok' : 'faint'}" style="font-size:15px">◆</span>
      <div style="flex:1">
        <div><strong>${esc(g.name)}</strong> <span class="mono faint">${esc(g.id)}</span>
          ${g.active ? '<span class="ok" style="font-weight:700"> ● 启用中</span>' : '<span class="faint">未启用</span>'}${g.note ? ' <span class="faint">· ' + esc(g.note) + '</span>' : ''}</div>
        <div class="mono faint" style="font-size:11px; margin-top:2px">${g.models.length} 个模型：${esc(g.models.slice(0, 6).join(' → '))}${g.models.length > 6 ? ' → …' : ''}</div>
        <div style="font-size:11px; margin-top:2px">${g.keysByProvider ? Object.entries(g.keysByProvider).map(([p, ks]) => `<span class="mono">${esc(p)}: ${ks.length} 把Key</span>`).join(' · ') : '<span class="faint">Key 池：渠道默认</span>'}</div>
      </div>
      <div class="mono faint" style="font-size:11px">model: group:${esc(g.id)}</div>
      ${g.active
        ? `<button type="button" class="ghost sm" data-action="activate-route-group">停用</button>`
        : `<button type="button" class="sm" data-action="activate-route-group" data-group-id="${esc(g.id)}">设为启用</button>`}
      <button type="button" class="ghost sm" data-action="open-route-group" data-group-id="${esc(g.id)}" aria-label="编辑 ${esc(g.name)}">编辑</button>
      <button type="button" class="ghost sm" data-action="delete-route-group" data-group-id="${esc(g.id)}" aria-label="删除 ${esc(g.name)}">删除</button>
    </div>`).join('');
}
async function activateRouteGroup(id) {
  const result = await api('/admin/api/route-groups/activate', { method: 'POST', body: JSON.stringify({ id: id || null }) });
  assertMutationOk(result, '切换路由组');
  toast(id ? '已启用该路由组（auto 请求由其接管）' : '已恢复默认任务链路');
  await loadRouteGroups();
}
async function openRouteGroupDlg(gid) {
  RG_EDITING = gid || null;
  RG_PICKED = [];
  RG_KEYS = {}; RG_KEYS_MASKED = {}; RG_KEYS_TOUCHED = {};
  await ensureRgCatalog(); // 圈选池依赖 CATALOG（切换页面时已拉，兜底再拉一次）
  const g = gid ? RG_LIST.find((x) => x.id === gid) : null;
  $('#rg_dlg_title').textContent = g ? '编辑路由组：' + g.name : '新建路由组';
  $('#rg_name').value = g ? g.name : '';
  $('#rg_note').value = g ? (g.note || '') : '';
  $('#rg_search').value = '';
  if (g) { RG_PICKED = [...g.models]; }
  // 供应商下拉 + Key 池区（按当前选中模型涉及的供应商动态生成）
  const provs = [...new Set((LAST.providers || []).filter((p) => p.enabled !== false).map((p) => p.name))];
  $('#rg_prov').innerHTML = '<option value="">全部供应商</option>' + provs.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
  if (g && g.keysByProvider) {
    for (const [provider, keys] of Object.entries(g.keysByProvider)) {
      RG_KEYS_MASKED[provider] = [...keys];
      RG_KEYS_TOUCHED[provider] = false;
    }
  }
  renderRgPicker();
  renderRgSelected();
  renderRgKeys();
  $('#rg_active').checked = !!(g && g.active);
  $('#rg_smart').checked = !!(g && g.smart);
  renderRgTiers();
  $('#rg_hint').textContent = '';
  $('#dlgRouteGroup').showModal();
}
function rgCatalogPool() {
  // 圈选池：全渠道 chat 模型（CATALOG 未加载时按需拉一次，全异步场景兜底）
  return (typeof CATALOG !== 'undefined' && CATALOG.length) ? CATALOG : [];
}
async function ensureRgCatalog() {
  if (typeof CATALOG === 'undefined' || !CATALOG.length) await loadCatalog();
}
function renderRgPicker() {
  const q = ($('#rg_search').value || '').toLowerCase();
  const prov = $('#rg_prov').value;
  const pool = rgCatalogPool().filter((m) =>
    (!q || m.id.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q)) && (!prov || m.provider === prov));
  const picked = new Set(RG_PICKED);
  $('#rg_picker').innerHTML = pool.slice(0, 200).map((m) => {
    const on = picked.has(m.qualified);
    return `<label style="display:flex; gap:6px; align-items:center; padding:2px 0; cursor:pointer">
      <input type="checkbox" data-action="rg-toggle-model" data-model="${esc(m.qualified)}" ${on ? 'checked' : ''} aria-label="加入模型 ${esc(m.id)}" style="width:auto">
      <span style="flex:1">${esc(m.id)}</span>
      ${m.free ? '<span class="ok" style="font-size:10px">FREE</span>' : ''}
      <span class="faint" style="font-size:10px">${esc(m.provider)}</span>
    </label>`;
  }).join('') || '<span class="faint">无匹配</span>' + (pool.length > 200 ? `<div class="faint" style="margin-top:4px">仅显示前 200 条，请用搜索缩小范围（共 ${pool.length}）</div>` : '');
}
function rgToggle(qid, on) {
  if (on && !RG_PICKED.includes(qid)) RG_PICKED.push(qid);
  if (!on) RG_PICKED = RG_PICKED.filter((x) => x !== qid);
  renderRgSelected();
  renderRgKeys();
  renderRgTiers();
}
function renderRgSelected() {
  $('#rg_selected').innerHTML = RG_PICKED.map((qid, i) => `
    <div style="display:flex; gap:6px; align-items:center; padding:2px 0">
      <span class="mono faint">${i + 1}.</span>
      <span style="flex:1">${esc(qid)}</span>
      <button type="button" class="ghost sm" data-action="rg-move" data-index="${i}" data-delta="-1" ${i === 0 ? 'disabled' : ''} aria-label="上移 ${esc(qid)}">↑</button>
      <button type="button" class="ghost sm" data-action="rg-move" data-index="${i}" data-delta="1" ${i === RG_PICKED.length - 1 ? 'disabled' : ''} aria-label="下移 ${esc(qid)}">↓</button>
      <button type="button" class="ghost sm" data-action="rg-remove-model" data-model="${esc(qid)}" aria-label="移除 ${esc(qid)}">✕</button>
    </div>`).join('') || '<span class="faint">尚未勾选模型</span>';
}
function rgMove(i, d) {
  const j = i + d;
  if (j < 0 || j >= RG_PICKED.length) return;
  [RG_PICKED[i], RG_PICKED[j]] = [RG_PICKED[j], RG_PICKED[i]];
  renderRgSelected();
}
function maskKeyUi(key) {
  const value = String(key || '');
  if (value.length <= 10) return value.slice(0, 3) + '****';
  return value.slice(0, 6) + '****' + value.slice(-4);
}
function renderRgKeys() {
  // 涉及供应商 = 已选模型的供应商
  const provs = [...new Set(RG_PICKED.map((q) => q.split('/')[0]))];
  $('#rg_keys').innerHTML = provs.map((provider) => {
    const touched = !!RG_KEYS_TOUCHED[provider];
    const displayKeys = touched ? (RG_KEYS[provider] || []).map(maskKeyUi) : (RG_KEYS_MASKED[provider] || []);
    const hasStoredPool = displayKeys.length > 0;
    return `<div style="margin-bottom:6px">
      <div style="display:flex; align-items:center; gap:8px">
        <strong class="mono key-provider">${esc(provider)}</strong>
        <span class="faint" style="font-size:11px; flex:1">${hasStoredPool ? displayKeys.length + ' 把（首选失败自动换下一把）' : '留空=用渠道默认 Key 池'}</span>
        <button type="button" class="ghost sm" data-action="rg-add-key" data-provider="${esc(provider)}" aria-label="为 ${esc(provider)} 添加 Key">＋ 加 Key</button>
        ${hasStoredPool ? `<button type="button" class="ghost sm" data-action="rg-clear-keys" data-provider="${esc(provider)}" aria-label="清空 ${esc(provider)} Key 池">清空</button>` : ''}
      </div>
      <div class="mono faint" style="font-size:11px; margin-top:2px">${displayKeys.map((key, index) => 'Key' + (index + 1) + ': ' + esc(key)).join('<br>')}</div>
    </div>`;
  }).join('') || '<span class="faint">先在左侧勾选模型，再按需绑定 Key 池</span>';
}
function rgAddKey(provider) {
  const key = prompt(`为 ${provider} 添加 Key（可多次添加，顺序即轮询顺序）：`);
  if (!key || !key.trim()) return;
  if (!RG_KEYS_TOUCHED[provider]) RG_KEYS[provider] = [];
  RG_KEYS[provider].push(key.trim());
  RG_KEYS_TOUCHED[provider] = true;
  renderRgKeys();
}
function rgClearKeys(provider) {
  delete RG_KEYS[provider];
  delete RG_KEYS_MASKED[provider];
  RG_KEYS_TOUCHED[provider] = true;
  renderRgKeys();
}
async function saveRouteGroup() {
  const name = $('#rg_name').value.trim();
  if (!name) return toast('组名称必填', false);
  if (!RG_PICKED.length) return toast('至少勾选 1 个模型', false);
  // 仅回传用户明确编辑过的池；没有任何 touched 时完全省略 keysByProvider。
  const keysByProvider = buildTouchedKeyPatch(RG_KEYS_TOUCHED, RG_KEYS);
  const body = { name, note: $('#rg_note').value.trim(), models: RG_PICKED, smart: $('#rg_smart').checked, setActive: $('#rg_active').checked };
  if (keysByProvider !== undefined) body.keysByProvider = keysByProvider;
  if (RG_EDITING) body.id = RG_EDITING;
  const result = await api('/admin/api/route-groups', { method: 'POST', body: JSON.stringify(body) });
  assertMutationOk(result, '保存路由组');
  $('#dlgRouteGroup').close();
  toast((body.setActive ? '路由组已保存并启用（auto 请求由其接管）' : '路由组已保存') + ' · 请求 model 可填 group:' + result.id);
  await loadRouteGroups();
}
function rgTierOf(m) {
  // 能力分档：catalog 已带 benchRank/benchTier/benchSource（arena.ai 排名 + 启发式兜底）
  return m.benchTier || 'std';
}
function renderRgTiers() {
  const box = $('#rg_tiers');
  if (!box) return;
  if (!$('#rg_smart').checked) { box.innerHTML = ''; return; }
  const byModel = new Map((CATALOG || []).map((m) => [m.qualified, m]));
  const tiers = { lite: [], std: [], deep: [] };
  for (const qid of RG_PICKED) {
    const m = byModel.get(qid) || { id: qid, benchTier: 'std', benchRank: null, benchSource: 'none' };
    tiers[rgTierOf(m)].push(m);
  }
  // 每档内按 benchRank 升序（能力最强在前）
  for (const k of Object.keys(tiers)) tiers[k].sort((a, b) => (a.benchRank ?? 9999) - (b.benchRank ?? 9999));
  const LABELS = { lite: '⚡ 轻量档（简单任务优先）', std: '◈ 常规档（一般任务）', deep: '★ 深度档（复杂任务优先）' };
  const fmt = (m) => {
    const r = m.benchRank != null ? ' #' + m.benchRank : '';
    const src = m.benchSource === 'arena' ? '' : ' 估';
    return esc(m.id) + '<span class="faint">' + r + src + '</span>';
  };
  box.innerHTML = Object.entries(tiers).filter(([, ms]) => ms.length).map(([t, ms]) =>
    `<div style="margin-bottom:3px"><span class="faint">${LABELS[t]}：</span>${ms.map(fmt).join('、')}</div>`
  ).join('') + '<div class="faint" style="margin-top:4px">#N = arena.ai 竞技场 Overall 排名（数据越靠前能力越强）；「估」= 未上榜，按命名/价格推算</div>';
}
async function delRouteGroup(id) {
  if (!confirm('确定删除该路由组？')) return;
  const result = await api('/admin/api/route-groups?id=' + encodeURIComponent(id), { method: 'DELETE' });
  assertMutationOk(result, '删除路由组');
  toast('已删除');
  await loadRouteGroups();
}
