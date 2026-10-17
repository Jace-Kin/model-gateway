'use strict';

(() => {
  const key = 'model-gateway-theme';
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let preference = null;
  try { preference = localStorage.getItem(key); } catch (_) {}
  if (preference !== 'light' && preference !== 'dark') preference = null;
  function applyTheme() {
    const theme = preference || (media.matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#0a0d10' : '#f3f6f7';
    const button = document.getElementById('theme_toggle');
    if (button) {
      const label = theme === 'dark' ? '切换到浅色模式' : '切换到深色模式';
      button.setAttribute('aria-label', label);
      button.title = label;
    }
  }
  applyTheme();
  document.addEventListener('DOMContentLoaded', () => {
    applyTheme();
    document.getElementById('theme_toggle').addEventListener('click', () => {
      preference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(key, preference); } catch (_) {}
      applyTheme();
    });
  });
  media.addEventListener('change', () => { if (!preference) applyTheme(); });
  window.addEventListener('storage', (event) => {
    if (event.key !== key && event.key !== null) return;
    preference = event.newValue === 'light' || event.newValue === 'dark' ? event.newValue : null;
    applyTheme();
  });
})();

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---- TESTABLE CORE START ----
class AdminApiError extends Error {
  constructor(message, status = 0, data = null) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.data = data;
  }
}

function safeHttpUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch (_) {
    return '';
  }
}

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));

function sanitizeUiState(state) {
  const safe = state && typeof state === 'object' ? { ...state } : {};
  safe.tokens = Array.isArray(state?.tokens)
    ? state.tokens.map((token) => {
        const clean = { ...token };
        delete clean.key;
        return clean;
      })
    : [];
  return safe;
}

function applyProviderKeys(body, touched, text) {
  if (!touched) return body;
  body.keys = String(text || '').split('\n').map((key) => key.trim()).filter(Boolean);
  return body;
}

function buildTouchedKeyPatch(touched, values) {
  const entries = Object.entries(touched || {}).filter(([, wasTouched]) => wasTouched);
  if (!entries.length) return undefined;
  return Object.fromEntries(entries.map(([provider, wasTouched]) => [provider, Array.isArray(values?.[provider]) ? values[provider] : []]));
}

function buildSettingsDirtyPayload(baseline, current) {
  if (!baseline || !current) return null;
  const body = {};
  for (const key of Object.keys(current)) {
    if (baseline[key] !== current[key]) body[key] = current[key];
  }
  return Object.keys(body).length ? body : null;
}

function clearLegacyAdminTokens(sessionStore, localStore) {
  try { sessionStore?.removeItem('mg_token'); } catch (_) {}
  try { localStore?.removeItem('mg_token'); } catch (_) {}
}
clearLegacyAdminTokens(window.sessionStorage, window.localStorage);

async function parseJsonResponse(response) {
  const text = await response.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new AdminApiError(`服务器返回非 JSON（HTTP ${response.status}）`, response.status);
  }
}

function assertMutationOk(result, label = '操作') {
  if (!result || result.ok !== true) {
    throw new AdminApiError(result?.error || `${label}失败`, result?.status || 0, result || null);
  }
  return result;
}

class SseBuffer {
  constructor() { this.text = ''; }
  push(chunk, flush = false) {
    this.text += String(chunk || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = [];
    let boundary;
    while ((boundary = this.text.indexOf('\n\n')) >= 0) {
      blocks.push(this.text.slice(0, boundary));
      this.text = this.text.slice(boundary + 2);
    }
    if (flush && this.text.trim()) {
      blocks.push(this.text);
      this.text = '';
    }
    return blocks;
  }
}

function parseSseBlock(block) {
  const data = String(block || '').split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n').trim();
  if (data === '[DONE]') return { done: true, payload: null, error: '' };
  if (!data) return { done: false, payload: null, error: '' };
  try {
    return { done: false, payload: JSON.parse(data), error: '' };
  } catch (_) {
    return { done: false, payload: null, error: 'SSE 事件包含无效 JSON' };
  }
}
// ---- TESTABLE CORE END ----

const safeNumber = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;

function toast(msg, ok = true) {
  const t = $('#toast');
  t.innerHTML = `<span class="${ok ? 'ok' : 'bad'}">${esc(msg)}</span>`;
  t.style.display = 'block';
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.style.display = 'none'), 4000);
}

function handleUiError(error) {
  const cancelled = error?.name === 'AbortError';
  const message = cancelled ? '请求已取消' : (error?.message || '操作失败');
  if (!cancelled) toast(message, false);
  return false;
}

async function api(path, opts = {}) {
  const { timeoutMs = 15000, signal, headers: suppliedHeaders, ...fetchOptions } = opts;
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort(signal?.reason);
  if (signal?.aborted) abortFromCaller();
  else signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const headers = new Headers(suppliedHeaders || {});
  if (fetchOptions.body != null && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  try {
    const response = await fetch(path, { ...fetchOptions, headers, credentials: 'same-origin', signal: controller.signal });
    const data = await parseJsonResponse(response);
    // 统一错误结构兼容：服务端 admin 错误为 { error: { message } }，这里归一化为字符串，
    // 既有 `r.error` 直接当字符串用的业务代码无需改动。
    if (data && typeof data.error === 'object' && data.error && 'message' in data.error) {
      data.error = data.error.message;
    }
    if (response.status === 401) {
      clearTimeout(statePollTimer);
      statePollController?.abort();
      // 携带原因跳转：账户被删除/禁用/改密后，会话会被服务端撤销，
      // 用户回来时应知道是"被管理员操作"而不是"自己莫名掉线"。
      const reason = typeof data?.error === 'string' ? data.error : '管理会话已失效';
      location.replace(`/admin/login?next=%2Fadmin&reason=${encodeURIComponent(reason)}`);
      throw new AdminApiError('管理会话已失效', 401, data);
    }
    if (!response.ok) {
      throw new AdminApiError(typeof data?.error === 'string' ? data.error : `请求失败（HTTP ${response.status}）`, response.status, data);
    }
    if (data?.error) throw new AdminApiError(String(data.error), response.status, data);
    return data;
  } catch (error) {
    if (timedOut) throw new AdminApiError(`请求超时（${timeoutMs}ms）`, 0);
    if (error instanceof AdminApiError) throw error;
    if (error?.name === 'AbortError') throw error;
    throw new AdminApiError(error?.message || '网络请求失败', 0);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortFromCaller);
  }
}

// ---- 侧栏导航 ----
const TITLES = {
  dashboard: ['Console', '运行总览 · 多供应商统一网关'],
  runtime:   ['Runtime', '进程、请求与子系统健康状态'],
  providers: ['Channels', '供应商渠道 · 多 Key 池 · 额度探测'],
  models:    ['Models', '模型库 · 全供应商模型清单与 ID 对照'],
  promotions:['Promotions', '活动中心 · 供应商限时免费 / 折扣与人工活动'],
  tokens:    ['Tokens', 'API 子密钥 · 额度 / 限流 / 过期'],
  logs:      ['Request Log', '请求日志 · 降级链路追踪'],
  playground:['Playground', '演练场 · 真实链路测试与路由观察'],
  chains:    ['Routing', '路由链路与模型别名'],
  settings:  ['Settings', '网关参数 · 配置备份 · 接入'],
};
function activatePage(name) {
  const tab = document.querySelector(`.tab[data-page="${name}"]`);
  const title = TITLES[name];
  const page = $('#page-' + name);
  if (!tab || !title || !page) return;
  $$('.tab').forEach((item) => {
    const active = item === tab;
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  $$('.page').forEach((item) => item.classList.toggle('active', item === page));
  $('#page_title').textContent = title[0];
  $('#page_crumb').textContent = title[1];
  if (name === 'runtime') {
    loadRuntimeStatus().then(() => scheduleRuntimePoll()).catch(handleUiError);
  } else {
    stopRuntimePolling();
  }
  if (name === 'logs') loadLogs().catch(handleUiError);
  if (name === 'playground') fillPlaygroundModels();
  if (name === 'models') loadCatalog().catch(handleUiError);
  if (name === 'promotions') {
    // 活动中心实时同步：进入页面立即加载并启动 30s 自动轮询；离开页面停止
    if (typeof loadPromotions === 'function') loadPromotions().catch(handleUiError);
    if (typeof schedulePromoPoll === 'function') schedulePromoPoll();
  } else if (typeof stopPromoPoll === 'function') {
    stopPromoPoll();
  }
  if (name === 'settings') {
    // 进入设置页即体检当前管理员 Token（只回指纹，不回明文）
    if (typeof loadAdminTokenStatus === 'function') loadAdminTokenStatus().catch(() => {});
    // 用户账户管理仅对 admin 角色可见并加载
    const card = document.getElementById('users_card');
    if (card) {
      api('/admin/api/me').then((me) => {
        const isAdmin = me && me.isAdmin;
        card.style.display = isAdmin ? '' : 'none';
        if (isAdmin && typeof loadUsers === 'function') loadUsers();
        const note = document.getElementById('users_remote_note');
        if (note) {
          note.textContent = isAdmin
            ? (me.remoteConsoleEnabled ? '远程工作台已开启：非本机访问将只展示用户登录窗口。' : '远程工作台未开启：只有本机可访问。')
            : '你以只读用户身份登录，账户管理仅管理员可见。';
        }
      }).catch(() => {});
    }
  }
  if (name === 'chains') {
    loadRouteGroups().catch(handleUiError);
    if (!CATALOG.length) loadCatalog().catch(handleUiError);
  }
}

function switchPage(name) { activatePage(name); }

// 看板「最近上架 → 查看模型库」：切到模型库并自动勾选「最近上架」，清掉会掩盖结果的筛选
function openRecentModels() {
  if ($('#cat_recent')) {
    $('#cat_recent').checked = true;
    $('#cat_q').value = '';
    $('#cat_prov').value = '';
    $('#cat_type').value = '';
    $('#cat_free').checked = false;
    $('#cat_vision').checked = false;
    CATALOG_PAGE = 1;
  }
  switchPage('models');
}
