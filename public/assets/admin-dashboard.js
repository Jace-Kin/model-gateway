'use strict';

// 最近上架只消费已核实的上线记录，目录日期不参与展示。
function renderNewModels(s) {
  const card = $('#newmodels_card');
  card.style.display = '';
  const all = (s.newModels || []).slice().sort((a, b) => b.ts - a.ts);
  const freeModels = new Map((s.providers || []).map(p => [p.name, new Set((p.models || []).filter(m => m.free === true).map(m => m.id))]));
  const chips = all.map((e) => {
    const freeBadge = freeModels.get(e.provider)?.has(e.model)
      ? ' <span class="ok" title="该供应商的模型免费状态（含限时免费），以供应商实际计费规则为准" style="display:inline-block;border:1px solid currentColor;border-radius:3px;padding:0 4px;font-size:11px;line-height:1.5;white-space:nowrap">免费</span>' : '';
    const days = Math.max(0, Math.floor((Date.now() - e.ts) / 86400000));
    const ago = e.dateBasis === 'availability_announcement_date' ? '供应商可用性公告日期' : e.dateBasis === 'supplier_publish_time' ? '供应商公布日期' : e.datePrecision === 'day' ? '官方上线日期' : (days === 0 ? '24 小时内上架' : days + ' 天前上架');
    const date = (e.launchedAt || '').slice(0, 10);
    return `<span class="mono" style="border:1px solid var(--mint); padding:3px 10px; border-radius:4px; font-size:12px">` +
      `<span class="ok" style="font-weight:700">NEW</span> ${esc(e.model)}${freeBadge}` +
      ` <span class="faint">· ${esc(e.displayName || e.provider)} · ${esc(date)} · ${ago}</span></span>`;
  });
  const feeds = s.launchProviders || [];
  // 如实统计启用渠道中日期来源未确认或数据不可用的：
  // ① 未配置官方日期源（dateVerified=false）；② 已配置但抓取失败/陈旧/需认证（error/stale/needs_auth）。
  const incomplete = feeds.filter(f => f.status !== 'disabled' && (!f.dateVerified || f.status === 'error' || f.status === 'stale' || f.status === 'needs_auth')).length;
  const note = incomplete ? `<div class="faint" style="width:100%;font-size:12px;margin-top:4px">按供应商官方公告或公布日期展示；${incomplete} 个渠道日期来源尚未确认或数据不可用，不代表没有新模型。</div>` : '';
  $('#st_newmodels').innerHTML = (chips.join('') || '<span class="faint" style="font-size:12px">暂无可展示的近 7 天记录。</span>') + note;
}

// ---- 时钟 ----
function tickClock() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  $('#clock').textContent = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
setInterval(tickClock, 1000); tickClock();

function fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}
function fmtUptime(s) {
  if (s == null) return '—';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${m}m` : `${m}m${s % 60}s`;
}

let LAST = null;
let SETTINGS_BASELINE = null;
let SETTINGS_DIRTY = false;
let stateLoadGeneration = 0;
let DEFAULTS_CHAINS_DIRTY = false;
let DEFAULTS_ALIASES_DIRTY = false;

// 多行文本 → 规则数组（去空行、去首尾空白）
function parseLines(text) {
  return String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

// 网络防护状态提示：远程开放却无 TLS/白名单时明确警示（凭据会明文过网）
function renderNetGuardHint(values) {
  const el = $('#netguard_hint');
  if (!el) return;
  const remote = $('#s_remote').value === 'true';
  const hasTls = !!(($('#s_tls_cert').value || '').trim() && ($('#s_tls_key').value || '').trim());
  const allowCount = parseLines($('#s_ipallow').value).length;
  if (!remote) {
    el.innerHTML = '<span class="ok">当前仅本机可访问，网络层无需额外防护。</span>';
    el.className = 'muted';
    return;
  }
  if (hasTls && allowCount > 0) {
    el.innerHTML = '<span class="ok">远程已开启：HTTPS 与 IP 白名单均已配置。</span>';
    el.className = 'muted';
    return;
  }
  const missing = [];
  if (!hasTls) missing.push('未配置 HTTPS（Token 与口令将明文传输）');
  if (allowCount === 0) missing.push('未设置 IP 白名单（任何来源都可尝试）');
  el.innerHTML = `<span class="warn">远程已开启，但 ${esc(missing.join('；'))}。建议至少配置其中一项。</span>`;
  el.className = 'muted';
}

function readSettingsForm() {
  return {
    strategy: $('#s_strategy').value,
    weightedPool: Number($('#s_pool').value) || 3,
    requestTimeoutMs: Number($('#s_timeout').value) || 120000,
    streamIdleTimeoutMs: Number($('#s_idle').value) || 120000,
    autoBanThreshold: Number($('#s_ban').value) || 0,
    autoBanMinutes: Number($('#s_banmin').value) || 10,
    allowRemoteAdmin: $('#s_remote').value === 'true',
    ipAllowlist: parseLines($('#s_ipallow').value),
    trustedProxies: parseLines($('#s_proxies').value),
    rateLimit: {
      enabled: Number($('#s_rl_max').value) > 0,
      maxPerWindow: Number($('#s_rl_max').value) || 600,
      windowSeconds: Number($('#s_rl_win').value) || 60,
    },
    tls: {
      enabled: !!(($('#s_tls_cert').value || '').trim() && ($('#s_tls_key').value || '').trim()),
      certFile: ($('#s_tls_cert').value || '').trim(),
      keyFile: ($('#s_tls_key').value || '').trim(),
    },
    webhookUrl: $('#s_webhook').value.trim(),
    replay: $('#s_replay').value === 'true',
    cache: $('#s_cache').value === 'true',
    modelSyncHours: Number($('#s_modelsync').value) || 6,
    priceSyncHours: Number($('#s_pricesync').value) || 1,
    autoSyncOnMiss: $('#s_autosync').value === 'true',
  };
}

function writeSettingsForm(values) {
  $('#s_strategy').value = values.strategy;
  $('#s_pool').value = values.weightedPool;
  $('#s_timeout').value = values.requestTimeoutMs;
  $('#s_idle').value = values.streamIdleTimeoutMs;
  $('#s_ban').value = values.autoBanThreshold;
  $('#s_banmin').value = values.autoBanMinutes;
  $('#s_remote').value = String(values.allowRemoteAdmin);
  $('#s_ipallow').value = (values.ipAllowlist || []).join('\n');
  $('#s_proxies').value = (values.trustedProxies || []).join('\n');
  $('#s_rl_max').value = (values.rateLimit && values.rateLimit.maxPerWindow) || 600;
  $('#s_rl_win').value = (values.rateLimit && values.rateLimit.windowSeconds) || 60;
  $('#s_tls_cert').value = (values.tls && values.tls.certFile) || '';
  $('#s_tls_key').value = (values.tls && values.tls.keyFile) || '';
  renderNetGuardHint(values);
  $('#s_webhook').value = values.webhookUrl || '';
  $('#s_replay').value = String(values.replay);
  $('#s_cache').value = String(values.cache);
  $('#s_modelsync').value = values.modelSyncHours;
  $('#s_pricesync').value = values.priceSyncHours;
  $('#s_autosync').value = String(values.autoSyncOnMiss);
}

function applySettingsFromState(state) {
  if (SETTINGS_DIRTY) return;
  const current = readSettingsForm();
  const gateway = state.gateway || {};
  const next = { ...current };
  for (const key of Object.keys(current)) {
    if (Object.prototype.hasOwnProperty.call(gateway, key)) next[key] = gateway[key];
  }
  writeSettingsForm(next);
  SETTINGS_BASELINE = readSettingsForm();
  SETTINGS_DIRTY = false;
}

function markSettingsDirty() {
  SETTINGS_DIRTY = !!(SETTINGS_BASELINE && buildSettingsDirtyPayload(SETTINGS_BASELINE, readSettingsForm()));
}

// ---- 权限感知：只读用户禁用一切写操作，避免"点了才知道没权限" ----
let ME = { isAdmin: true, role: 'admin', username: null, principal: 'admin' };

async function loadIdentity() {
  try {
    const me = await api('/admin/api/me');
    if (me && !me.error) ME = me;
  } catch (_) {
    // 身份读取失败按最保守处理：只读
    ME = { isAdmin: false, role: 'user', username: null, principal: 'user' };
  }
  applyRoleToUi();
  return ME;
}

// 只读模式：禁用所有 data-action 为写操作的控件，并给出说明
// 只读模式要禁用的写操作。**由 test-admin-assets.js 交叉校验**：
// 页面与 JS 模板里任何会改状态的动作都必须在此列出，漏一个只读用户就会撞 403。
const WRITE_ACTIONS = new Set([
  // 账户与凭据（含 JS 模板内联生成的用户行操作）
  'save-admin-token', 'preview-admin-token', 'logout',
  'open-user-dialog', 'create-user', 'toggle-user', 'promote-user',
  'reset-user-password', 'delete-user',
  'regenerate-key', 'import-config', 'export-config',
  // 渠道与模型
  'save-provider', 'test-provider', 'toggle-provider', 'delete-provider',
  'test-all', 'sync-models', 'sync-all-models',
  // 令牌
  'save-token', 'toggle-token', 'delete-token',
  // 路由与链路（含路由组与默认链路编辑器）
  'save-route-group', 'delete-route-group', 'activate-route-group',
  'rg-toggle-model', 'rg-add-key', 'rg-clear-keys',
  'save-chains', 'save-aliases', 'add-alias', 'vc-delete-alias',
  // 统计
  'clear-stats',
  // 配置
  'save-settings',
  // 活动中心（人工活动增删改）
  'promo-save', 'promo-delete', 'promo-toggle', 'promo-open-add',
  // 演练场会产生真实调用与费用
  'run-playground',
]);

function applyRoleToUi() {
  const isAdmin = ME.isAdmin !== false;
  // 顶栏身份标识
  const badge = document.getElementById('identity_badge');
  if (badge) {
    badge.textContent = isAdmin
      ? (ME.username ? `管理员 · ${ME.username}` : '管理员')
      : `只读 · ${ME.username || 'user'}`;
    badge.className = isAdmin ? 'ok' : 'warn';
  }
  if (isAdmin) {
    // 管理员：恢复之前被禁用的控件
    document.querySelectorAll('[data-ro-disabled]').forEach((el) => {
      el.disabled = false;
      el.removeAttribute('data-ro-disabled');
      el.removeAttribute('title');
    });
    document.querySelectorAll('[data-ro-hidden]').forEach((el) => { el.style.display = ''; el.removeAttribute('data-ro-hidden'); });
    return;
  }
  // 只读：隐藏纯管理入口，禁用写操作
  document.querySelectorAll('[data-action]').forEach((el) => {
    if (WRITE_ACTIONS.has(el.dataset.action)) {
      el.disabled = true;
      el.setAttribute('data-ro-disabled', '1');
      el.setAttribute('title', '你当前为只读用户，该操作需要管理员权限');
    }
  });
  // 表单控件一律只读
  document.querySelectorAll('#page-settings input, #page-settings select, #page-settings textarea').forEach((el) => {
    el.disabled = true;
    el.setAttribute('data-ro-disabled', '1');
  });
  // 设置页顶部横幅说明
  const banner = document.getElementById('readonly_banner');
  if (banner) {
    banner.style.display = '';
    banner.textContent = `你以只读身份登录（用户 ${ME.username || ''}）。可以查看看板、日志与模型库，但无法修改任何配置或管理账户。`;
  }
}

async function loadState(opts = {}) {
  const { silent = false, signal } = opts;
  const loadGeneration = ++stateLoadGeneration;
  try {
  const rawState = await api('/admin/api/state', { signal });
  if (loadGeneration !== stateLoadGeneration) return false;
  const s = sanitizeUiState(rawState);
  if (!s || s.error) { $('#live_led').classList.add('off'); return toast(s?.error || '加载失败', false); }
  LAST = s;
  renderNewModels(s);
  if ($('#page-models').classList.contains('active')) renderCatalog();
  $('#live_led').classList.remove('off');
  $('#ver').textContent = 'v' + s.version;

  // ---- 看板 ----
  let st = null;
  try { st = await api('/admin/api/stats', { signal }); }
  catch (error) { if (!silent) toast('统计数据加载失败：' + error.message, false); }
  if (loadGeneration !== stateLoadGeneration) return false;
  if (st && !st.error) {
    $('#st_calls').textContent = safeNumber(st.today.calls);
    $('#st_rate').innerHTML = st.today.successRate == null ? '—' : safeNumber(st.today.successRate) + '<small>%</small>';
    $('#st_tokens').textContent = fmtTokens(st.today.tokensIn) + ' / ' + fmtTokens(st.today.tokensOut);
    $('#st_latency').innerHTML = safeNumber(st.historyStats.avgLatency) + '<small>ms</small>';
    $('#st_uptime').textContent = fmtUptime(s.gateway.uptimeSec);
    $('#st_models').textContent = s.providers.filter((p) => p.enabled).reduce((n, p) => n + p.models.length, 0);
    SNAPSHOT_AGE = s.snapshotAge || {};
    // 成本报表
    api('/admin/api/costs?days=30', { signal }).then((cr) => {
      if (!cr || !cr.byProvider) return;
      const rows = Object.entries(cr.byProvider).filter(([, v]) => v.calls > 0)
        .sort((a, b) => b[1].usd - a[1].usd).slice(0, 10);
      $('#st_costs tbody').innerHTML = rows.map(([name, v]) =>
        `<tr><td>${esc(name)}</td><td class="mono">${safeNumber(v.calls)}</td><td class="mono">${fmtTokens(v.tokensIn)} / ${fmtTokens(v.tokensOut)}</td>
        <td class="mono ${v.usd > 0 ? 'warn' : 'ok'}">${v.usd > 0 ? '$' + v.usd.toFixed(4) : '<span class="ok">free</span>'}</td></tr>`).join('')
      }).catch(() => {});
    $('#side_uptime').textContent = fmtUptime(s.gateway.uptimeSec);
    $('#st_providers tbody').innerHTML = st.providers.map((r) => {
      const rate = r.calls ? Math.round((1 - r.errors / r.calls) * 100) : null;
      return `<tr><td>${esc(r.name)}</td><td class="mono">${safeNumber(r.calls)}</td><td class="mono ${r.errors ? 'warn' : ''}">${safeNumber(r.errors)}</td>
        <td>${rate == null ? '<span class="faint">—</span>' : rate + '%'}</td><td class="mono">${fmtTokens(r.tokensIn)} / ${fmtTokens(r.tokensOut)}</td>
        <td class="mono">${r.usd ? '$' + safeNumber(r.usd).toFixed(4) : '<span class="faint">—</span>'}</td></tr>`;
    }).join('') || '<tr><td colspan="6" class="muted">今日暂无调用</td></tr>';
    const maxModelCalls = st.models.length ? st.models[0].calls : 0;
    $('#st_models_t tbody').innerHTML = st.models.map((m) => {
      const w = Math.max(3, Math.round(m.calls / Math.max(1, maxModelCalls) * 100));
      return `<tr><td class="mono">${esc(m.model)}</td>
        <td><div class="hbar"><i style="width:${w}%"></i></div></td>
        <td class="mono">${safeNumber(m.calls)}</td><td class="mono">${safeNumber(m.avgMs)}ms</td>
        <td class="mono">${fmtTokens(m.tokensIn)} / ${fmtTokens(m.tokensOut)}</td></tr>`;
    }).join('') || '<tr><td colspan="5" class="muted">暂无数据</td></tr>';
    const taskEntries = Object.entries(st.tasks).sort((a, b) => b[1] - a[1]);
    const maxTask = taskEntries.length ? taskEntries[0][1] : 0;
    $('#st_tasks tbody').innerHTML = taskEntries.map(([k, v]) =>
      `<tr><td class="mono">${esc(k)}</td>
        <td><div class="hbar b"><i style="width:${Math.max(3, Math.round(v / Math.max(1, maxTask) * 100))}%"></i></div></td>
        <td class="mono">${safeNumber(v)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">暂无数据</td></tr>';
  }

  // ---- 健康度（滑动窗口 + 趋势快照） ----
  try {
    const mr = await api('/admin/api/metrics', { signal });
    const trendArr = mr?.trends || [];
    const spark = (qid) => {
      const pts = trendArr.map((t) => t.scores?.[qid]).filter((v) => v != null);
      if (pts.length < 2) return '<span class="faint">—</span>';
      const w = 64, hgt = 18;
      const step = w / (pts.length - 1);
      const path = pts.map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(hgt - (v / 100) * hgt).toFixed(1)}`).join(' ');
      const lastScore = pts[pts.length - 1];
      const color = lastScore >= 80 ? 'var(--mint)' : lastScore <= 30 ? 'var(--red)' : 'var(--amber)';
      return `<svg width="${w}" height="${hgt}" style="vertical-align:middle"><path d="${path}" fill="none" stroke="${color}" stroke-width="1.5"/></svg>`;
    };
    const rows = Object.entries(mr?.metrics || {}).sort((a, b) => (b[1].score ?? 0) - (a[1].score ?? 0));
    $('#st_health tbody').innerHTML = rows.map(([qid, h]) => {
      const score = h.score == null ? null : safeNumber(h.score, 0);
      const low = score != null && score <= 30;
      const cls = score == null ? '' : score >= 80 ? 'ok' : low ? 'bad' : '';
      const bar = score == null
        ? `<div class="flex" style="gap:8px"><div class="hbar"></div><b class="mono muted" style="font-size:11px">样本不足</b></div>`
        : `<div class="flex" style="gap:8px"><div class="hbar"><i style="width:${score}%; ${low ? 'background:linear-gradient(90deg,rgba(255,92,106,.4),var(--red))' : ''}"></i></div><b class="mono ${cls}">${score}</b></div>`;
      return `<tr><td class="mono">${esc(qid)}</td>
        <td>${bar}</td>
        <td class="mono ${h.successRate < 50 ? 'warn' : ''}">${h.successRate == null ? '—' : safeNumber(h.successRate)}%</td>
        <td class="mono">${h.p50 == null ? '—' : safeNumber(h.p50)}ms</td><td class="mono">${h.p95 == null ? '—' : safeNumber(h.p95)}ms</td><td class="mono">${safeNumber(h.n)}</td>
        <td>${spark(qid)}</td></tr>`;
    }).join('') || '<tr><td colspan="7" class="muted">窗口内暂无采样（发起请求后生成）</td></tr>';
  } catch (_) {}
  if (loadGeneration !== stateLoadGeneration) return false;

  $('#ep').textContent = `http://localhost:${s.gateway.port}/v1`;
  $('#key').textContent = s.gateway.apiKeyMasked;
  $('#tb_ep').textContent = `localhost:${s.gateway.port}`;
  $('#tb_key').textContent = s.gateway.apiKeyMasked;
  $('#curl').textContent =
`curl http://localhost:${s.gateway.port}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <网关Key>" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'`;
  $('#zcode').textContent =
`设置 → 供应商 → 添加 OpenAI 兼容
  baseURL: http://localhost:${s.gateway.port}/v1
  apiKey : 主密钥或任一令牌 Key
  model  : auto（智能路由）/ 任意模型 ID`;

  // ---- 渠道 ----
  const quotaMap = {};
  try { const qr = await api('/admin/api/quota', { signal }); if (qr && qr.quotas) Object.assign(quotaMap, qr.quotas); } catch (_) {}
  if (loadGeneration !== stateLoadGeneration) return false;
  const fmtQuota = (q) => {
    if (!q) return null;
    if (!q.ok) return { cls: 'muted', text: '官方无额度接口 · 本地统计' };
    const fresh = q.ageMs != null && q.ageMs < 15 * 60000;
    const tired = usageTired(q);
    let text = '';
    if (q.kind === 'credits' && q.unit === 'USD') {
      text = q.remaining != null ? `额度剩余 $${(+q.remaining).toFixed(2)} / $${+q.limit}` : '额度不限';
      if (q.usedToday != null && q.dailyCap) text += ` · free 今日 ${q.usedToday}/${q.dailyCap} 次`;
    } else if (q.kind === 'credits') {
      text = q.remaining != null ? `剩余 ${q.remaining} / ${q.limit} ${q.unit}` : `${q.unit}不限`;
      if (q.creditsToday != null) text += ` · 今日消费 $${q.creditsToday.toFixed(4)}`;
    } else if (q.kind === 'usd') {
      text = q.remaining != null ? `剩余 $${(+q.remaining).toFixed(3)} / $${+q.limit}` : '额度不限（按量）';
    } else if (q.kind === 'requests') {
      if (q.perModel) {
        const used = q.perModelUsed || {};
        const parts = Object.entries(q.perModel).map(([mid, cap]) => `${mid} ${used[mid]?.calls ?? 0}/${cap}`);
        text = `RPD ${parts.join(' · ')}` + (q.usedToday != null ? ` · 本地总 ${q.usedToday}` : '');
      } else {
        text = q.usedToday != null ? `本地今日 ${q.usedToday} 次` : '按官方限额';
      }
    }
    if (q.windows && q.windows.length) {
      text += '（' + q.windows.map((w) => `${w.window} 剩${w.remaining}`).join('，') + '）';
    }
    return { cls: tired ? 'bad' : fresh ? 'ok' : 'muted', text: text + (q.note ? ` · ${q.note}` : '') };
  };
  function usageTired(q) {
    if (!q || !q.ok) return false;
    if (q.exhausted === true) return true;
    if ((q.kind === 'credits' || q.kind === 'usd')) {
      if (q.remaining != null && q.remaining <= 0) return true;
    }
    if (q.kind === 'credits' && q.usedToday != null && q.dailyCap) return q.usedToday >= q.dailyCap;
    if (q.kind === 'requests' && q.perModel) {
      const used = q.perModelUsed || {};
      return Object.entries(q.perModel).some(([mid, cap]) => (used[mid]?.calls ?? 0) >= cap);
    }
    return false;
  }

  $('#providers').innerHTML = s.providers.map((p) => {
    const cd = p.cooldownUntil && p.cooldownUntil > Date.now();
    const ban = p.ban && p.ban.until > Date.now();
    const dot = !p.enabled ? 'off' : ban ? 'ban' : cd ? 'cooldown' : 'on';
    const status = !p.enabled ? '已禁用' : ban ? `自动禁用至 ${new Date(p.ban.until).toLocaleTimeString()}` : cd ? `冷却至 ${new Date(p.cooldownUntil).toLocaleTimeString()}` : '正常';
    const q = fmtQuota(p.officialQuota);
    // 订阅渠道徽标（tier=subscription 路由最优先）+ token 过期倒计时
    const tierBadge = p.type === 'oauth'
      ? `<span class="ok" style="font-weight:700; margin-left:6px" title="订阅账号渠道（OAuth），路由层级最高（subscription > free > paid）">⭐ 订阅</span>`
      : p.tier === 'free' ? '<span class="mono faint" style="margin-left:6px" title="路由层级：免费">free 层</span>' : '';
    const oauthLine = p.type === 'oauth' && p.oauthExpiry
      ? `<div class="prov-line"><span>Token 过期 <b class="${p.oauthExpiry - Date.now() < 30 * 60000 ? 'warn' : 'ok'}">${new Date(p.oauthExpiry).toLocaleTimeString()}</b>（自动续期，401 自愈）</span></div>`
      : '';
    return `<div class="prov-card">
      <div class="prov-head">
        <div class="prov-id">
          <span class="dot ${dot}"></span><b class="prov-name">${esc(p.displayName)}</b>${tierBadge}
          <span class="mono faint">${esc(p.name)}</span>
          <span class="wchip">W ${safeNumber(p.weight, 1)}</span>
        </div>
        <div class="flex">
          <button type="button" class="ghost sm" data-action="test-provider" data-provider="${esc(p.name)}" aria-label="测试 ${esc(p.displayName || p.name)}">测试</button>
          <button type="button" class="ghost sm" data-action="refresh-quota" data-provider="${esc(p.name)}" aria-label="刷新 ${esc(p.displayName || p.name)} 额度">额度</button>
          <button type="button" class="ghost sm" data-action="edit-provider" data-provider="${esc(p.name)}" aria-label="编辑 ${esc(p.displayName || p.name)}">编辑</button>
          <button type="button" class="ghost sm" data-action="toggle-provider" data-provider="${esc(p.name)}" aria-label="${p.enabled ? '禁用' : '启用'} ${esc(p.displayName || p.name)}">${p.enabled ? '禁用' : '启用'}</button>
          <button type="button" class="danger sm" data-action="delete-provider" data-provider="${esc(p.name)}" aria-label="删除 ${esc(p.displayName || p.name)}">删除</button>
        </div>
      </div>
      <div class="prov-meta mono">${esc(p.baseURL)} · ${p.type === 'oauth' ? 'OAuth 凭据' : `Key×${safeNumber(p.keyCount, 1)} ${esc(p.apiKeyMasked)}`}</div>
      ${oauthLine}
      <div class="prov-line">
        <span>今日 <b>${safeNumber(p.todayCalls)}</b>${p.dailyLimit ? ` / ${safeNumber(p.dailyLimit)}` : ''}</span>
        <span>免费 <b class="${p.todayFreeCalls ? 'ok' : ''}">${safeNumber(p.todayFreeCalls)}</b></span>
        <span>错误 <b class="${p.todayErrors ? 'warn' : ''}">${safeNumber(p.todayErrors)}</b></span>
        <span>模型 <b>${p.models.length}</b> · 免费 ${p.models.filter((model) => model.free).length}</span>
        <span class="${dot === 'on' ? 'ok' : dot === 'off' ? 'bad' : 'warn'}">${status}</span>
      </div>
      ${q ? `<div class="${q.cls} mono quota-line">💰 ${esc(q.text)}</div>` : ''}
      ${SNAPSHOT_AGE[p.name] != null && SNAPSHOT_AGE[p.name] > 14 ? `<div class="warn mono quota-line">📄 价格快照已 ${SNAPSHOT_AGE[p.name]} 天未更新，建议重新抓取</div>` : ''}
      <div class="test-result mono"></div>
    </div>`;
  }).join('');

  // ---- 令牌 ----
  $('#tokens tbody').innerHTML = s.tokens.map((t) => {
    let quotaCell = '不限';
    if (t.quotaType) {
      const used = t.quotaType === 'requests' ? t.used.calls : (t.quotaType === 'usd' ? +(t.used.usd || 0).toFixed(4) : (t.used.tokensIn + t.used.tokensOut));
      const pct = t.quotaLimit ? Math.min(100, Math.round(used / t.quotaLimit * 100)) : 0;
      const unit = t.quotaType === 'requests' ? '次' : t.quotaType === 'usd' ? '$' : 'tk';
      quotaCell = `<div class="mono">${safeNumber(used)}/${safeNumber(t.quotaLimit)} ${unit}</div>
        <div class="bar ${pct >= 100 ? 'bad' : pct >= 80 ? 'amber' : ''}" style="max-width:110px"><div style="width:${pct}%"></div></div>`;
    }
    return `<tr>
      <td><b>${esc(t.name)}</b>${t.enabled ? '' : ' <span class="bad">已禁用</span>'}</td>
      <td class="mono">${esc(t.keyMasked || '（已隐藏）')}
        <button type="button" class="ghost sm" style="padding:1px 8px; margin-left:6px" data-action="token-copy-help">复制需重认证</button></td>
      <td>${t.enabled ? '<span class="ok">● 启用</span>' : '<span class="bad">● 禁用</span>'}</td>
      <td>${quotaCell}</td>
      <td class="mono">${fmtTokens(t.used.tokensIn)} / ${fmtTokens(t.used.tokensOut)}</td>
      <td class="mono">${t.used.usd ? '$' + t.used.usd.toFixed(4) : '—'}</td>
      <td class="mono muted" style="max-width:200px; overflow:hidden; text-overflow:ellipsis">${t.allowedModels.length ? esc(t.allowedModels.join(', ')) : '不限'}</td>
      <td class="mono">${t.rpm ? safeNumber(t.rpm) : '—'}</td>
      <td class="mono muted">${t.expiresAt ? esc(t.expiresAt.slice(0, 10)) : '—'}</td>
      <td>
        <div class="flex" style="gap:5px">
          <button type="button" class="ghost sm" data-action="edit-token" data-token-id="${esc(t.id)}" aria-label="编辑 ${esc(t.name)}">编辑</button>
          <button type="button" class="ghost sm" data-action="toggle-token" data-token-id="${esc(t.id)}" data-enable="${!t.enabled}" aria-label="${t.enabled ? '停用' : '启用'} ${esc(t.name)}">${t.enabled ? '停用' : '启用'}</button>
          <button type="button" class="danger sm" data-action="delete-token" data-token-id="${esc(t.id)}" aria-label="删除 ${esc(t.name)}">删除</button>
        </div>
      </td>
    </tr>`;
  }).join('') || '<tr><td colspan="9" class="muted">还没有令牌，点击「新增令牌」发放</td></tr>';

  // ---- 链路 & 别名（可视化） ----
  const defaultsDialogOpen = $('#dlgDefaults')?.open;
  if (!defaultsDialogOpen && !DEFAULTS_CHAINS_DIRTY && !DEFAULTS_ALIASES_DIRTY) {
    VC_CHAINS = JSON.parse(JSON.stringify(s.chains || {}));
    VC_ALIASES = Object.entries(s.aliases || {});
    DEFAULTS_CHAINS_DIRTY = false;
    DEFAULTS_ALIASES_DIRTY = false;
    renderVisualChains();
    renderVisualAliases();
    renderDefaultList();
  }

  // ---- 设置 ----
  $('#s_port').textContent = s.gateway.port;
  applySettingsFromState(s);
  return true;
  } catch (error) {
    $('#live_led').classList.add('off');
    if (error?.name !== 'AbortError' && !silent) toast(error?.message || '加载失败', false);
    return false;
  }
}
