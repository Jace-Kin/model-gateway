'use strict';

// ---- 日志页 ----
let LOGROWS = [];
async function loadLogs() {
  const f = $('#logFilter').value;
  const r = await api('/admin/api/logs?limit=200' + (f ? '&filter=' + f : ''));
  if (!r || r.error) return toast(r?.error || '加载失败', false);
  LOGROWS = r.logs || [];
  $('#logs tbody').innerHTML = LOGROWS.map((h) => `<tr>
    <td class="mono faint">${new Date(h.ts).toLocaleTimeString()}</td>
    <td>${esc(h.kind || 'chat')}${h.taskType && h.kind !== 'embeddings' ? ' <span class="faint">· ' + esc(h.taskType) + '</span>' : ''}</td>
    <td>${esc(h.token || '—')}</td>
    <td class="mono faint">${esc(shortClient(h.client))}</td>
    <td class="mono">${h.cache ? '⚡ 缓存' : esc(h.used || '全部失败')}</td>
    <td>${h.ok ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>'}</td>
    <td class="mono">${h.latencyMs}ms</td>
    <td class="mono">${fmtTokens(h.tokensIn || 0)} / ${fmtTokens(h.tokensOut || 0)}${h.usd ? ` · $${Number(h.usd).toFixed(4)}` : ''}</td>
    <td>${h.stream ? '流式' : '非流'}</td>
    <td class="mono faint" style="max-width:250px; overflow:hidden; text-overflow:ellipsis">${esc((h.chain || []).join(' → '))}</td>
    <td>${h.replayAvailable ? `<button type="button" class="ghost sm" data-action="open-replay" data-timestamp="${esc(h.ts)}" aria-label="查看请求响应原文" title="查看请求/响应原文">查看</button>` : '<span class="faint">—</span>'}</td>
  </tr>`).join('') || '<tr><td colspan="11" class="muted">暂无记录</td></tr>';
}

// 回放详情：/admin/api/replay/:ts（gateway.replay 开启时才有数据）
async function openReplay(ts) {
  const r = await api('/admin/api/replay/' + ts);
  if (!r || r.error) return toast(r?.error || '无回放数据', false);
  const fmt = (v) => { try { return typeof v === 'string' ? v : JSON.stringify(v, null, 2); } catch (_) { return String(v); } };
  $('#rp_request').textContent = fmt(r.request);
  $('#rp_response').textContent = fmt(r.response);
  $('#rp_meta').textContent = new Date(ts).toLocaleTimeString();
  $('#dlgReplay').showModal();
}

function shortClient(ua) {
  if (!ua) return '—';
  const s = String(ua);
  if (/zcode/i.test(s)) return 'ZCode';
  if (/curl/i.test(s)) return 'curl';
  if (/python/i.test(s)) return 'Python';
  if (/Mozilla|Chrome|Safari|Firefox/i.test(s)) return '浏览器';
  return s.slice(0, 18);
}

// ---- 令牌操作 ----
let editTokenId = null;
function openTokenDlg() {
  editTokenId = null;
  $('#t_name').value = ''; $('#t_key').value = ''; $('#t_qtype').value = ''; $('#t_qlimit').value = '';
  $('#t_models').value = '[]'; $('#t_rpm').value = ''; $('#t_exp').value = ''; $('#t_enabled').checked = true;
  $('#dlgToken').showModal();
}
function editToken(id) {
  const t = LAST.tokens.find((x) => x.id === id);
  if (!t) return;
  editTokenId = id;
  $('#t_name').value = t.name; $('#t_key').value = ''; $('#t_qtype').value = t.quotaType || '';
  $('#t_qlimit').value = t.quotaLimit || ''; $('#t_models').value = JSON.stringify(t.allowedModels);
  $('#t_rpm').value = t.rpm || ''; $('#t_exp').value = t.expiresAt ? t.expiresAt.slice(0, 10) : '';
  $('#t_enabled').checked = t.enabled;
  $('#dlgToken').showModal();
}
async function saveToken() {
  let models;
  try { models = JSON.parse($('#t_models').value); }
  catch (error) { return toast('模型范围 JSON 错误: ' + error.message, false); }
  if (!Array.isArray(models) || models.some((model) => typeof model !== 'string')) return toast('模型范围必须是字符串数组', false);
  const body = {
    name: $('#t_name').value.trim(),
    quotaType: $('#t_qtype').value || null,
    quotaLimit: $('#t_qlimit').value ? Number($('#t_qlimit').value) : null,
    allowedModels: models,
    rpm: $('#t_rpm').value ? Number($('#t_rpm').value) : null,
    expiresAt: $('#t_exp').value || null,
    enabled: $('#t_enabled').checked,
  };
  const oneTimeKey = $('#t_key').value.trim();
  if (oneTimeKey) body.key = oneTimeKey;
  if (editTokenId) body.id = editTokenId;
  if (!body.name) return toast('名称必填', false);
  const result = await api('/admin/api/tokens', { method: 'POST', body: JSON.stringify(body) });
  assertMutationOk(result, '保存令牌');
  $('#dlgToken').close();
  if (result.token?.key) {
    await copyText(result.token.key);
    toast('令牌已保存；新 Key 已复制一次，页面不再保留完整值', true);
  } else {
    toast('令牌已保存', true);
  }
  await loadState();
}
async function toggleToken(id, enable) {
  const result = await api('/admin/api/tokens', { method: 'POST', body: JSON.stringify({ id, enabled: enable }) });
  assertMutationOk(result, '切换令牌');
  await loadState();
}
async function delToken(id) {
  if (!confirm('确定删除该令牌？')) return;
  const result = await api('/admin/api/tokens/delete/' + encodeURIComponent(id), { method: 'POST' });
  assertMutationOk(result, '删除令牌');
  toast('已删除');
  await loadState();
}
