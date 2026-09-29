'use strict';

async function saveSettings() {
  markSettingsDirty();
  const body = buildSettingsDirtyPayload(SETTINGS_BASELINE, readSettingsForm());
  if (!body) return toast('没有需要保存的设置变更', true);
  if (Object.prototype.hasOwnProperty.call(body, 'webhookUrl') && body.webhookUrl && !safeHttpUrl(body.webhookUrl)) {
    return toast('Webhook URL 仅允许 http/https', false);
  }
  const result = await api('/admin/api/settings', { method: 'POST', body: JSON.stringify(body) });
  assertMutationOk(result, '保存设置');
  SETTINGS_BASELINE = readSettingsForm();
  SETTINGS_DIRTY = false;
  toast('设置已保存');
}
async function saveAdminToken() {
  const token = $('#s_admintoken').value;
  const confirmation = $('#s_admintoken2').value;
  if (!token) return toast('请输入新的管理 Token', false);
  if (token.length < 16) return toast('新管理 Token 至少需要 16 个字符', false);
  if (token !== confirmation) return toast('两次输入的新 Token 不一致', false);
  const local = evaluateTokenStrength(token);
  if (!local.ok) return toast(`Token 强度不足：${local.issues.join('；')}`, false);
  if (!confirm('确定更新管理员 Token？\n\n其他所有已登录设备都会被强制退出，需要用新 Token 重新登录。')) return;
  const result = await api('/admin/api/admin-token/rotate', { method: 'POST', body: JSON.stringify({ newAdminToken: token }) });
  if (!result || result.error) {
    const detail = result && Array.isArray(result.reasons) && result.reasons.length ? `（${result.reasons.join('、')}）` : '';
    return toast((result && result.error ? result.error : '更新失败') + detail, false);
  }
  assertMutationOk(result, '更新管理 Token');
  $('#s_admintoken').value = '';
  $('#s_admintoken2').value = '';
  previewTokenStrength();
  loadAdminTokenStatus();
  toast(result.reauthenticated ? 'Token 已更新；其他会话已撤销，本机无需重新登录' : 'Token 已更新；其他会话已撤销');
}

// ---- 管理员 Token：强度体检与更新 ----
// 与服务端 isWeakCredential 保持同一套规则（服务端是最终裁决方，这里只做即时反馈）。
const WEAK_TOKEN_HEAD = /^(?:admin|password|secret|token|test|demo|local|changeme|change[-_]?me)/i;
const WEAK_TOKEN_WORDS = new Set(['admin', 'admin-local', 'password', 'changeme', 'change-me', 'secret', 'test', 'test-only', 'local', 'gateway', 'sk-local', 'sk-gateway-local-2026']);

function evaluateTokenStrength(value) {
  const v = String(value || '');
  const issues = [];
  if (!v) return { score: 0, ok: false, issues, variety: 0, label: '未输入' };
  if (v.length < 16) issues.push(`长度不足（当前 ${v.length} 位，需 ≥16 位）`);
  if (WEAK_TOKEN_WORDS.has(v.toLowerCase()) || /^sk-gateway-local-/.test(v.toLowerCase())) issues.push('属于常见弱口令');
  if (WEAK_TOKEN_HEAD.test(v)) issues.push('不得以 admin/password/token 等词开头');
  if (new Set(v).size <= 4) issues.push(`字符种类仅 ${new Set(v).size} 种（需 ≥5 种）`);
  let variety = 0;
  if (/[a-z]/.test(v)) variety++;
  if (/[A-Z]/.test(v)) variety++;
  if (/\d/.test(v)) variety++;
  if (/[^A-Za-z0-9]/.test(v)) variety++;
  const score = Math.min(100, Math.round((Math.min(v.length, 40) / 40) * 60 + variety * 10));
  return { score, ok: issues.length === 0, issues, variety, label: issues.length === 0 ? '强度合格' : '强度不足' };
}

function previewTokenStrength() {
  const value = $('#s_admintoken').value;
  const confirmation = $('#s_admintoken2').value;
  const box = $('#admintoken_strength');
  if (!box) return;
  if (!value) { box.innerHTML = ''; return; }
  const r = evaluateTokenStrength(value);
  const color = r.ok ? 'var(--mint)' : (r.score >= 50 ? 'var(--amber)' : 'var(--red)');
  const bar = `<div style="height:4px;background:var(--line);border-radius:2px;margin:4px 0;overflow:hidden"><div style="height:100%;width:${r.score}%;background:${color}"></div></div>`;
  let html = `<span style="color:${color}">${r.label}</span> <span class="muted">（${r.score}/100，${value.length} 位，${r.variety} 类字符）</span>${bar}`;
  if (r.issues.length) {
    html += `<ul style="margin:4px 0 0;padding-left:18px;color:var(--amber);font-size:12px;">${r.issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
  }
  if (confirmation && confirmation !== value) {
    html += `<div style="color:var(--red);margin-top:4px;">两次输入不一致</div>`;
  } else if (confirmation && confirmation === value) {
    html += `<div style="color:var(--mint);margin-top:4px;">两次输入一致 ✓</div>`;
  }
  box.innerHTML = html;
}

async function loadAdminTokenStatus() {
  const el = $('#admintoken_status');
  if (!el) return;
  try {
    const r = await api('/admin/api/admin-token/status');
    if (!r || r.error) { el.textContent = '无法读取 Token 状态'; return; }
    const envNote = r.envPinned ? ' · <strong style="color:var(--amber)">已被环境变量接管</strong>（在此修改不会生效）' : '';
    el.innerHTML = r.strong
      ? `当前 Token 强度合格 · 长度 ${r.length} 位 · 指纹 <code>${esc(r.fingerprint)}</code>${envNote}`
      : `当前 Token 强度不足：${(r.issues || []).map((x) => esc(x)).join('、')}（下次启动可能被自动替换）${envNote}`;
  } catch (_) {
    el.textContent = '无法读取 Token 状态';
  }
}
async function logoutAdmin() {
  if (!confirm('退出后将清除此浏览器及当前 Cookie 对应的管理会话，确定？')) return;
  location.href = '/admin/api/auth/logout';
}
async function regenKey() {
  if (!confirm('确定重置网关主密钥？所有使用旧密钥的客户端需要更新！')) return;
  const result = await api('/admin/api/settings', { method: 'POST', body: JSON.stringify({ regenerateApiKey: true }) });
  assertMutationOk(result, '重置主密钥');
  const oneTimeKey = result.apiKey;
  if (oneTimeKey) {
    const copied = await copyText(oneTimeKey);
    toast(copied ? '新主密钥已复制一次；完整值未写入页面' : '新主密钥已生成，但浏览器拒绝自动复制', true);
  } else {
    toast('主密钥已重置，但响应未提供一次性完整值', false);
  }
  await loadState();
}
async function exportCfg() {
  const config = await api('/admin/api/config', { timeoutMs: 30000 });
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new AdminApiError('配置导出响应无效');
  const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  const objectUrl = URL.createObjectURL(blob);
  link.href = objectUrl;
  link.download = 'config-backup-' + new Date().toISOString().slice(0, 10) + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}
async function importCfg(input) {
  const file = input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    if (!confirm('导入将合并覆盖同名渠道（密钥为空保留原值），确定？')) return;
    const result = await api('/admin/api/config/import', { method: 'POST', body: text });
    assertMutationOk(result, '导入配置');
    toast('配置已导入');
    await loadState();
  } finally {
    input.value = '';
  }
}
function copyKey() {
  toast('当前只有脱敏主密钥；请重新认证，或使用重置接口返回的一次性完整值', false);
}
async function copyText(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(String(text));
    toast('已复制');
    return true;
  } catch (_) {
    toast('复制失败，请检查浏览器剪贴板权限', false);
    return false;
  }
}

// ---- 用户账户池管理（仅管理员可见/可用） ----
let USERS = [];
let CURRENT_ROLE = 'admin';

async function loadUsers(button) {
  // 只读用户不请求用户列表（接口虽可读，但管理入口对只读角色无意义且暴露账户结构）
  if (typeof ME !== 'undefined' && ME.isAdmin === false) return;
  if (button) { button.disabled = true; button.textContent = '加载中…'; }
  try {
    const r = await api('/admin/api/users');
    if (!r || r.error) { toast(r && r.error ? r.error : '读取用户列表失败', false); return; }
    USERS = r.users || [];
    renderUsers();
  } finally {
    if (button) { button.disabled = false; button.textContent = '↻ 刷新'; }
  }
}

function renderUsers() {
  const body = document.querySelector('#users_table tbody');
  if (!body) return;
  const roleTag = (u) => (u.role === 'admin'
    ? '<span class="ok">admin</span>' : '<span class="muted">user</span>');
  body.innerHTML = USERS.map((u) => {
    const flags = [];
    if (!u.enabled) flags.push('<span class="bad">已禁用</span>');
    if (u.mustChangePassword) flags.push('<span class="warn">待改密</span>');
    const last = u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : '从未登录';
    return `<tr>
      <td class="mono">${esc(u.username)}</td>
      <td>${roleTag(u)}</td>
      <td>${flags.length ? flags.join(' ') : '<span class="ok">正常</span>'}</td>
      <td class="mono muted">${esc(last)}</td>
      <td>
        <button class="ghost" data-action="toggle-user" data-user-id="${esc(u.id)}" data-user-enabled="${u.enabled}">${u.enabled ? '禁用' : '启用'}</button>
        <button class="ghost" data-action="promote-user" data-user-id="${esc(u.id)}" data-user-role="${esc(u.role)}">${u.role === 'admin' ? '降为 user' : '升为 admin'}</button>
        <button class="ghost" data-action="reset-user-password" data-user-id="${esc(u.id)}" data-user-name="${esc(u.username)}">重置密码</button>
        <button class="danger" data-action="delete-user" data-user-id="${esc(u.id)}" data-user-name="${esc(u.username)}">删除</button>
      </td>
    </tr>`;
  }).join('') || '<tr><td colspan="5" class="muted">还没有用户账户</td></tr>';
}

async function createUser() {
  const username = $('#u_username').value.trim();
  const password = $('#u_password').value;
  const role = $('#u_role').value;
  if (!username) return toast('请输入用户名', false);
  if (!password || password.length < 12) return toast('密码至少 12 个字符', false);
  const r = await api('/admin/api/users', {
    method: 'POST',
    body: JSON.stringify({ username, password, role, mustChangePassword: $('#u_must_change').checked }),
  });
  if (!r || r.error) return toast(r && r.error ? r.error : '创建失败', false);
  $('#dlgUser').close();
  $('#u_username').value = ''; $('#u_password').value = '';
  toast(`用户 ${r.user.username} 已创建`);
  loadUsers();
}

async function toggleUser(id, enabled) {
  const r = await api('/admin/api/users/update', { method: 'POST', body: JSON.stringify({ id, patch: { enabled: !enabled, unlock: true } }) });
  if (!r || r.error) return toast(r && r.error ? r.error : '操作失败', false);
  toast(enabled ? '账户已禁用，其会话已全部撤销' : '账户已启用');
  loadUsers();
}

async function promoteUser(id, role) {
  const next = role === 'admin' ? 'user' : 'admin';
  if (next === 'admin' && !confirm('提升为 admin 后，该用户可修改全部配置并管理其他账户。确定？')) return;
  const r = await api('/admin/api/users/update', { method: 'POST', body: JSON.stringify({ id, patch: { role: next } }) });
  if (!r || r.error) return toast(r && r.error ? r.error : '操作失败', false);
  toast(next === 'admin' ? '已提升为 admin' : '已降为 user');
  loadUsers();
}

async function resetUserPassword(id, username) {
  const password = prompt(`为「${username}」设置新密码（至少 12 个字符）：`);
  if (!password) return;
  if (password.length < 12) return toast('密码至少 12 个字符', false);
  if (!confirm('重置后该账户的所有会话立即失效。确定？')) return;
  const r = await api('/admin/api/users/reset-password', {
    method: 'POST', body: JSON.stringify({ id, password, forceChange: true }),
  });
  if (!r || r.error) return toast(r && r.error ? r.error : '重置失败', false);
  await copyText(password);
  toast('已重置并复制新密码；该用户首次登录后需自行修改');
  loadUsers();
}

async function deleteUser(id, username) {
  if (!confirm(`删除用户「${username}」？该账户的会话将立即失效，且无法恢复。`)) return;
  const r = await api('/admin/api/users/delete', { method: 'POST', body: JSON.stringify({ id }) });
  if (!r || r.error) return toast(r && r.error ? r.error : '删除失败', false);
  toast('用户已删除');
  loadUsers();
}

function openUserDialog() {
  $('#u_username').value = ''; $('#u_password').value = '';
  $('#u_role').value = 'user'; $('#u_must_change').checked = true;
  $('#dlgUser').showModal();
}

// ---- 演练场 ----
async function fillPlaygroundModels() {
  const key = pgKey();
  if (!key) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch('/v1/models', { headers: { Authorization: 'Bearer ' + key }, signal: controller.signal });
    if (!response.ok) throw new AdminApiError(`模型列表加载失败（HTTP ${response.status}）`, response.status);
    const j = await parseJsonResponse(response);
    if (!Array.isArray(j.data)) throw new AdminApiError('模型列表响应缺少 data 数组', response.status);
    const sel = $('#pg_model');
    const cur = sel.value;
    const opts = ['<option value="auto">auto — 智能路由</option>'];
    for (const m of j.data || []) {
      if (m.id === 'auto') continue;
      const gw = m.gateway || {};
      const label = gw.qualified ? m.id : m.id + (gw.free ? '  ·free' : '');
      opts.push(`<option value="${esc(m.id)}">${esc(label)}</option>`);
    }
    sel.innerHTML = opts.join('');
    if (cur) sel.value = cur;
  } catch (_) {
  } finally {
    clearTimeout(timer);
  }
}
async function runPlayground(btn) {
  const prompt = $('#pg_prompt').value.trim();
  if (!prompt) return toast('请输入用户消息', false);
  const key = pgKey();
  if (!key) return toast('请输入网关 Key', false);
  const messages = [];
  const system = $('#pg_system').value.trim();
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });
  const body = { model: $('#pg_model').value || 'auto', messages, max_tokens: Number($('#pg_maxtok').value) || 512 };
  const stream = $('#pg_stream')?.checked;
  if (stream) body.stream = true;
  const temperature = $('#pg_temp').value;
  if (temperature !== '') body.temperature = Number(temperature);
  if (btn) { btn.disabled = true; btn.textContent = '请求中…'; }
  $('#pg_out').textContent = '请求中…';
  $('#pg_meta').textContent = '等待响应';
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 130000);
  try {
    const response = await fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (response.status === 401) {
      try { localStorage.removeItem('mg_pg_key'); } catch (_) {}
      throw new AdminApiError('Key 无效，请重新输入', 401);
    }
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const payload = await parseJsonResponse(response);
        if (payload?.error) detail = typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error);
      } catch (_) {}
      throw new AdminApiError(detail, response.status);
    }
    const elapsed = Date.now() - startedAt;
    if (stream) {
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.toLowerCase().includes('text/event-stream') || !response.body) {
        throw new AdminApiError('响应不是 SSE（Content-Type 非 text/event-stream）', response.status);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const sse = new SseBuffer();
      let sawDone = false;
      let sawChoice = false;
      let text = '';
      let reasoning = '';
      let usage = null;
      let meta = { provider: '', model: '' };
      const consume = (block) => {
        const event = parseSseBlock(block);
        if (event.error) throw new AdminApiError(event.error, response.status);
        if (event.done) { sawDone = true; return; }
        const payload = event.payload;
        if (!payload || payload.error) throw new AdminApiError(payload?.error ? String(payload.error) : 'SSE 事件缺少有效 JSON', response.status);
        if (payload.gateway && typeof payload.gateway === 'object') meta = payload.gateway;
        if (payload.usage) usage = payload.usage;
        if (Array.isArray(payload.choices)) {
          sawChoice = true;
          const delta = payload.choices[0]?.delta || {};
          if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
          if (typeof delta.content === 'string') text += delta.content;
        }
      };
      $('#pg_out').textContent = '';
      while (!sawDone) {
        const { done, value } = await reader.read();
        const blocks = sse.push(done ? decoder.decode() : decoder.decode(value, { stream: true }), done);
        for (const block of blocks) {
          consume(block);
          if (sawDone) break;
        }
        if (done) break;
      }
      if (!sawDone) throw new AdminApiError('SSE 流已结束但缺少 [DONE]', response.status);
      if (!sawChoice) throw new AdminApiError('SSE 流缺少有效 choices，无法确认成功', response.status);
      const chain = Array.isArray(meta.chainTried) ? meta.chainTried : [];
      $('#pg_out').textContent = text + (reasoning ? '\n\n[reasoning] ' + reasoning : '') + '\n\n' + '─'.repeat(50) +
        '\n路由      ' + (meta.provider || '—') + ' / ' + (meta.model || '—') +
        '\n任务类型  ' + (meta.taskType || '—') +
        '\n尝试链    ' + (chain.join(' → ') || '—') +
        '\n耗时      ' + elapsed + 'ms（流式）' +
        '\ntokens    in ' + (usage?.prompt_tokens ?? '—') + ' / out ' + (usage?.completion_tokens ?? '—');
      $('#pg_meta').textContent = '✓ ' + (meta.provider || '') + '/' + (meta.model || '') + ' · ' + elapsed + 'ms（流式）';
      return;
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) throw new AdminApiError('响应不是 JSON', response.status);
    const payload = await parseJsonResponse(response);
    if (payload?.error) throw new AdminApiError(typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error), response.status);
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    if (!choice?.message) throw new AdminApiError('响应缺少有效 choices/message', response.status);
    const gateway = payload.gateway || {};
    const content = choice.message.content ?? JSON.stringify(choice, null, 2);
    const choiceReasoning = choice.message.reasoning_content ? `\n\n[reasoning] ${choice.message.reasoning_content}` : '';
    const chain = Array.isArray(gateway.chainTried) ? gateway.chainTried : [];
    $('#pg_out').textContent =
      `${content}${choiceReasoning}\n\n` + '─'.repeat(50) +
      `\n路由      ${gateway.provider || '—'} / ${gateway.model || payload.model || '—'}${gateway.fallbackIndex > 1 ? `（降级第 ${gateway.fallbackIndex} 顺位）` : ''}` +
      `\n任务类型  ${gateway.taskType || '—'}` +
      `\n尝试链    ${chain.join(' → ') || '—'}` +
      `\n耗时      ${gateway.latencyMs ?? elapsed}ms` +
      `\ntokens    in ${payload.usage?.prompt_tokens ?? '—'} / out ${payload.usage?.completion_tokens ?? '—'}${gateway.usageEstimated ? '（估算）' : ''}`;
    $('#pg_meta').textContent = `✓ ${gateway.provider || ''}/${gateway.model || ''} · ${gateway.latencyMs ?? elapsed}ms`;
  } catch (error) {
    const timedOut = error?.name === 'AbortError';
    const message = timedOut ? '请求超时（130s）' : error?.message || '请求失败';
    $('#pg_out').textContent = '请求失败：' + message;
    $('#pg_meta').textContent = '✗ 失败';
    toast(message, false);
  } finally {
    clearTimeout(timer);
    if (btn) { btn.disabled = false; btn.textContent = '发送请求'; }
  }
}

function pgKey() {
  try { localStorage.removeItem('mg_pg_key'); } catch (_) {}
  let k = sessionStorage.getItem('mg_pg_key');
  if (!k) {
    k = prompt('输入网关 Key（主密钥或任一令牌；仅保存在当前标签页）') || '';
    if (k) sessionStorage.setItem('mg_pg_key', k);
  }
  return k;
}

async function clearStats(btn) {
  if (!confirm('确定清空全部统计？今日用量、请求日志、令牌用量将归零（渠道配置不受影响）。')) return;
  if (btn) { btn.disabled = true; btn.textContent = '清空中…'; }
  try {
    const result = await api('/admin/api/stats/reset', { method: 'POST' });
    assertMutationOk(result, '清空统计');
    toast('统计已清空，从现在开始记录真实使用');
    await loadState();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🗑 清空统计数据'; }
  }
}
