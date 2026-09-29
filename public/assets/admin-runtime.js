'use strict';

let runtimePollTimer = null;
let runtimePollController = null;
let runtimePollGeneration = 0;
let runtimeSnapshot = null;
let runtimeAlerts = [];

const RUNTIME_STATUS_LABELS = {
  ok: '正常',
  healthy: '正常',
  ready: '就绪',
  idle: '空闲',
  enabled: '已启用',
  disabled: '已停用',
  unknown: '未知',
  stale: '数据陈旧',
  warning: '警告',
  error: '异常',
  failed: '失败',
  expired: '已过期',
  draining: '正在退出',
};

function runtimeStatus(status) {
  const key = String(status ?? 'unknown').toLowerCase();
  return RUNTIME_STATUS_LABELS[key] || status || '未知';
}

function runtimeStatusClass(status) {
  const key = String(status ?? '').toLowerCase();
  if (['ok', 'healthy', 'ready', 'idle', 'enabled'].includes(key)) return 'ok';
  if (['warning', 'stale', 'draining'].includes(key)) return 'warn';
  if (['error', 'failed', 'expired', 'disabled'].includes(key)) return 'bad';
  return 'muted';
}

function runtimeDate(value, fallback = '—') {
  if (value == null || value === '') return fallback;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : fallback;
}

function runtimeDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  const seconds = Math.floor(value / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function runtimeBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function runtimePercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  const percent = number > 0 && number <= 1 ? number * 100 : number;
  return `${Math.max(0, Math.min(100, percent)).toFixed(1)}%`;
}

function runtimeCountByStatus(values, failureStatuses = new Set(['error', 'failed', 'expired', 'disabled'])) {
  const rows = Array.isArray(values) ? values : [];
  const failed = rows.filter((item) => failureStatuses.has(String(item?.status || '').toLowerCase())).length;
  return { total: rows.length, failed, healthy: rows.length - failed };
}

function runtimeSyncRows(sync) {
  if (!sync || typeof sync !== 'object') return [];
  if (Array.isArray(sync)) return sync.map((item) => ({ name: item?.name || item?.provider || '未命名', ...item }));
  if (sync.providers && typeof sync.providers === 'object') {
    return Object.entries(sync.providers).map(([name, value]) => ({ name, ...(value && typeof value === 'object' ? value : { status: value }) }));
  }
  if (sync.models || sync.prices) {
    return [
      { name: '模型', ...(sync.models && typeof sync.models === 'object' ? sync.models : {}) },
      { name: '价格', ...(sync.prices && typeof sync.prices === 'object' ? sync.prices : {}) },
    ];
  }
  return [];
}

function runtimeOAuthRows(oauth) {
  if (!oauth || typeof oauth !== 'object') return [];
  if (Array.isArray(oauth)) return oauth;
  if (Array.isArray(oauth.entries)) return oauth.entries;
  const values = Object.values(oauth);
  if (values.every((value) => value && typeof value === 'object' && !Array.isArray(value))) {
    return Object.entries(oauth).map(([name, value]) => ({ name, ...value }));
  }
  return [oauth];
}

function setRuntimeDefinition(id, label, value, className = '', _unused, title = '') {
  const root = document.getElementById(id);
  if (!root) return;
  let row = [...root.children].find((item) => item.querySelector('dt')?.textContent === label);
  if (!row) {
    row = document.createElement('div');
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    row.append(term, detail);
    root.append(row);
  }
  const detail = row.querySelector('dd');
  detail.textContent = value ?? '—';
  detail.className = className;
  if (title) { detail.title = title; row.title = title; }
  else { delete detail.title; delete row.title; }
}

function renderRuntimeProcess(snapshot) {
  const process = snapshot.process || {};
  setRuntimeDefinition('runtime_process', '版本', process.version || snapshot.version || '—');
  setRuntimeDefinition('runtime_process', 'PID', process.pid ?? '—');
  setRuntimeDefinition('runtime_process', 'Node', process.nodeVersion || '—', 'mono');
  setRuntimeDefinition('runtime_process', '内存', `${runtimeBytes(process.rssBytes)} RSS · ${runtimeBytes(process.heapUsedBytes)} heap`, 'mono');
  setRuntimeDefinition('runtime_process', '配置代次', process.configGeneration ?? '—', 'mono');
  setRuntimeDefinition('runtime_process', '状态', process.draining ? '正在退出' : '运行中', process.draining ? 'warn' : 'ok');
  const sessions = snapshot.sessions || {};
  setRuntimeDefinition('runtime_process', '管理会话', `${sessions.sessions ?? 0} / ${sessions.maxSessions ?? '—'}`, 'mono');
}

function renderRuntimeRequests(snapshot) {
  const runtime = snapshot.runtime || {};
  const counters = runtime.counters || {};
  setRuntimeDefinition('runtime_request', '进行中', runtime.active ?? 0, 'mono');
  setRuntimeDefinition('runtime_request', '已启动', counters.started ?? 0, 'mono');
  setRuntimeDefinition('runtime_request', '已完成', counters.finished ?? 0, 'mono');
  setRuntimeDefinition('runtime_request', '成功 / 失败', `${counters.success ?? 0} / ${counters.failure ?? 0}`, 'mono');
  setRuntimeDefinition('runtime_request', '已中止', counters.aborted ?? 0, 'mono');
  setRuntimeDefinition('runtime_request', '最老请求', runtime.oldest ? runtimeDuration(runtime.oldest.ageMs) : '无', 'mono');
}

function renderRuntimeCache(snapshot) {
  const cache = snapshot.cache || {};
  const used = cache.size ?? cache.entries ?? cache.used;
  const max = cache.maxEntries ?? cache.max ?? cache.limit;
  setRuntimeDefinition('runtime_cache', '状态', runtimeStatus(cache.status ?? (cache.enabled === false ? 'disabled' : 'ok')), runtimeStatusClass(cache.status ?? (cache.enabled === false ? 'disabled' : 'ok')));
  setRuntimeDefinition('runtime_cache', '容量', max == null ? '未报告上限' : `${used ?? 0} / ${max}`, 'mono');
  setRuntimeDefinition('runtime_cache', '命中 / 未命中', `${cache.hits ?? 0} / ${cache.misses ?? 0}`, 'mono');
  setRuntimeDefinition('runtime_cache', '命中率', runtimePercent(cache.hitRate));
}

function renderRuntimeReplay(snapshot) {
  const replay = snapshot.replay || {};
  const size = replay.size ?? replay.entries ?? replay.totalBytes;
  const max = replay.maxEntries ?? replay.max ?? replay.maxBytes;
  setRuntimeDefinition('runtime_replay', '状态', runtimeStatus(replay.status ?? (replay.enabled === false ? 'disabled' : 'ok')), runtimeStatusClass(replay.status ?? (replay.enabled === false ? 'disabled' : 'ok')));
  setRuntimeDefinition('runtime_replay', '容量', max == null ? '未报告上限' : `${size ?? 0} / ${max}`, 'mono');
  setRuntimeDefinition('runtime_replay', '记录数', replay.enabled === false ? '—' : size ?? 0, 'mono');
  if (replay.note) setRuntimeDefinition('runtime_replay', '备注', replay.note, 'muted');
}

function renderRuntimeCapacity(snapshot) {
  const capacity = snapshot.capacity || {};
  const active = Number(capacity.active ?? 0);
  const max = Number(capacity.max ?? capacity.limit ?? 0);
  const utilization = capacity.utilization ?? (max > 0 ? active / max : 0);
  setRuntimeDefinition('runtime_capacity', '活动 / 上限', max ? `${active} / ${max}` : `${active} / —`, 'mono');
  setRuntimeDefinition('runtime_capacity', '排队', capacity.queued ?? 0, 'mono');
  setRuntimeDefinition('runtime_capacity', '已拒绝', capacity.rejected ?? 0, Number(capacity.rejected) > 0 ? 'warn' : 'mono');
  setRuntimeDefinition('runtime_capacity', '使用率', runtimePercent(utilization), Number(utilization) >= 0.9 ? 'warn' : 'ok');
}

function renderRuntimeSync(snapshot) {
  const rows = runtimeSyncRows(snapshot.sync);
  const counts = runtimeCountByStatus(rows);
  const attempts = rows.map((item) => item.lastAttemptAt ?? item.attemptedAt).filter(Boolean).map(Number).filter(Number.isFinite);
  setRuntimeDefinition('runtime_sync', '渠道', counts.total, 'mono');
  setRuntimeDefinition('runtime_sync', '正常', counts.healthy, 'ok');
  setRuntimeDefinition('runtime_sync', '异常', counts.failed, counts.failed ? 'bad' : 'ok');
  setRuntimeDefinition('runtime_sync', '最近尝试', attempts.length ? runtimeDate(Math.max(...attempts)) : '—');
}

function renderRuntimeOauth(snapshot) {
  const rows = runtimeOAuthRows(snapshot.oauth);
  const counts = runtimeCountByStatus(rows);
  const expiries = rows.map((item) => item.expiresAt ?? item.expiry).filter(Boolean).map(Number).filter(Number.isFinite);
  setRuntimeDefinition('runtime_oauth', '凭据', counts.total, 'mono');
  setRuntimeDefinition('runtime_oauth', '正常', counts.healthy, 'ok');
  setRuntimeDefinition('runtime_oauth', '异常 / 过期', counts.failed, counts.failed ? 'bad' : 'ok');
  setRuntimeDefinition('runtime_oauth', '最近到期', expiries.length ? runtimeDate(Math.min(...expiries)) : '—');
}

function renderRuntimePersistence(snapshot) {
  const persistence = snapshot.persistence || {};
  setRuntimeDefinition('runtime_persistence', '状态', runtimeStatus(persistence.status || 'unknown'), runtimeStatusClass(persistence.status));
  setRuntimeDefinition('runtime_persistence', '最近成功', runtimeDate(persistence.lastSuccessAt || persistence.updatedAt));
  setRuntimeDefinition('runtime_persistence', '写入延迟', persistence.lastLatencyMs == null ? '—' : runtimeDuration(persistence.lastLatencyMs), 'mono');
  setRuntimeDefinition('runtime_persistence', '连续失败', persistence.consecutiveFailures ?? 0, Number(persistence.consecutiveFailures) ? 'bad' : 'ok');
}

// 09 计量保真：把"估算 vs 真实""缓存盈亏""流式完整性""重试决策""模型漂移"摊开
function renderRuntimeMetering(data) {
  if (!data) return;
  const u = data.usage || {}, cache = data.cache || {}, st = data.streaming || {}, rt = data.retries || {};
  const pctTxt = (n) => (n == null ? '—' : `${n}%`);
  setRuntimeDefinition('runtime_metering', '估算占比', pctTxt(u.estimatedPct),
    u.estimatedPct > 30 ? 'warn' : 'ok', 'title',
    `最近 ${u.total || 0} 次请求中，${u.estimated || 0} 次 token 数为估算、${u.provider || 0} 次来自上游`);
  setRuntimeDefinition('runtime_metering', '缓存命中率', pctTxt(cache.hitRate), 'mono',
    'title', cache.breakEvenHint || '');
  const ttfb = st.ttfbP50 == null ? '—' : `${st.ttfbP50} / ${st.ttfbP95} ms`;
  setRuntimeDefinition('runtime_metering', '首字节 P50 / P95', ttfb, 'mono',
    'title', `平均每个流 ${st.avgChunks || 0} 个分片`);
  const trunc = st.truncated || 0;
  const reasonTxt = Object.entries(st.truncatedReasons || {}).map(([k, v]) => `${k}:${v}`).join(' ');
  setRuntimeDefinition('runtime_metering', '流式截断', trunc ? `${trunc} / ${st.total || 0}` : '0',
    trunc ? 'bad' : 'ok', 'title', reasonTxt ? `原因 ${reasonTxt}（截断的流在协议上与正常流无法区分，供应商可能已计费）` : '无截断');
  setRuntimeDefinition('runtime_metering', '重试 / 遵守 Retry-After', `${rt.withRetry || 0} / ${rt.retryAfterHonored || 0}`, 'mono',
    'title', `平均退避 ${rt.avgWaitsMs || 0}ms；重试即花费乘数，协议层无幂等键`);
  const drift = (data.drift || []).length;
  setRuntimeDefinition('runtime_metering', '模型漂移', drift, drift ? 'bad' : 'ok',
    'title', drift ? (data.drift[0].requested + ' → ' + data.drift[0].resolved) : '上游返回模型与请求一致');
}

function renderRuntimeAlerts(alerts, generatedAt) {  runtimeAlerts = Array.isArray(alerts) ? alerts : [];
  const root = document.getElementById('runtime_alerts');
  const count = document.getElementById('runtime_alert_count');
  if (count) count.textContent = runtimeAlerts.length;
  if (root) {
    root.innerHTML = runtimeAlerts.length
      ? runtimeAlerts.map((alert) => `<article class="runtime-alert ${alert.severity === 'critical' ? 'critical' : 'warning'}"><div><span class="runtime-alert-level">${esc(alert.severity || 'warning')}</span><strong>${esc(alert.message || '运行告警')}</strong></div><span class="mono">${esc(alert.type || 'unknown')}</span></article>`).join('')
      : '<div class="runtime-clear"><span aria-hidden="true">✓</span><strong>当前没有活动告警</strong><span class="muted">容量、同步、凭据、缓存、回放与请求生命周期均在阈值内。</span></div>';
  }
  const generated = document.getElementById('runtime_alerts_generated');
  if (generated) generated.textContent = generatedAt ? `评估于 ${runtimeDate(generatedAt)}` : '评估时间未知';
}

function renderRuntimeSummary(snapshot, alerts, alertGeneratedAt) {
  const process = snapshot.process || {};
  const runtime = snapshot.runtime || {};
  const critical = alerts.filter((alert) => alert.severity === 'critical').length;
  const warning = alerts.length - critical;
  const label = critical ? `${critical} 个严重告警` : warning ? `${warning} 个警告` : '运行正常';
  const health = document.getElementById('runtime_health');
  const healthNote = document.getElementById('runtime_health_note');
  const dot = document.getElementById('runtime_health_dot');
  if (health) health.textContent = label;
  if (healthNote) healthNote.textContent = process.draining ? '进程正在优雅退出' : `快照生成于 ${runtimeDate(snapshot.generatedAt || alertGeneratedAt)}`;
  if (dot) dot.className = `runtime-health-dot ${critical ? 'critical' : warning ? 'warning' : 'ok'}`;
  const active = document.getElementById('runtime_active');
  const uptime = document.getElementById('runtime_uptime');
  const updated = document.getElementById('runtime_updated');
  if (active) active.textContent = runtime.active ?? 0;
  if (uptime) uptime.textContent = fmtUptime(process.uptimeSec);
  if (updated) updated.textContent = `更新于 ${new Date().toLocaleTimeString()}`;
}

function renderRuntime(snapshot, alertPayload = {}) {
  runtimeSnapshot = snapshot || {};
  const alerts = Array.isArray(alertPayload.alerts) ? alertPayload.alerts : runtimeSnapshot.alerts || [];
  renderRuntimeProcess(runtimeSnapshot);
  renderRuntimeRequests(runtimeSnapshot);
  renderRuntimeCache(runtimeSnapshot);
  renderRuntimeReplay(runtimeSnapshot);
  renderRuntimeCapacity(runtimeSnapshot);
  renderRuntimeSync(runtimeSnapshot);
  renderRuntimeOauth(runtimeSnapshot);
  renderRuntimePersistence(runtimeSnapshot);
  renderRuntimeAlerts(alerts, alertPayload.generatedAt || runtimeSnapshot.generatedAt);
  renderRuntimeSummary(runtimeSnapshot, alerts, alertPayload.generatedAt || runtimeSnapshot.generatedAt);
}

async function loadRuntimeStatus(options = {}) {
  const { silent = false } = options;
  runtimePollController?.abort();
  runtimePollController = new AbortController();
  const signal = runtimePollController.signal;
  try {
    const [snapshot, alertPayload, metering] = await Promise.all([
      api('/admin/api/runtime', { signal, timeoutMs: 10000 }),
      api('/admin/api/alerts', { signal, timeoutMs: 10000 }),
      api('/admin/api/observability', { signal, timeoutMs: 10000 }).catch(() => null),
    ]);
    renderRuntime(snapshot, alertPayload);
    renderRuntimeMetering(metering);
    return true;
  } catch (error) {
    if (!silent && error?.name !== 'AbortError') {
      const health = document.getElementById('runtime_health');
      const note = document.getElementById('runtime_health_note');
      const dot = document.getElementById('runtime_health_dot');
      if (health) health.textContent = '状态读取失败';
      if (note) note.textContent = error?.message || '无法连接运行状态接口';
      if (dot) dot.className = 'runtime-health-dot critical';
    }
    throw error;
  }
}

function scheduleRuntimePoll(delay = 15000) {
  clearTimeout(runtimePollTimer);
  if (document.hidden || !document.getElementById('page-runtime')?.classList.contains('active')) return;
  const generation = ++runtimePollGeneration;
  runtimePollTimer = setTimeout(async () => {
    if (generation !== runtimePollGeneration || document.hidden) return;
    try { await loadRuntimeStatus({ silent: true }); }
    catch (_) {}
    scheduleRuntimePoll();
  }, delay);
}

async function refreshRuntimeStatus(button) {
  if (button) { button.disabled = true; button.textContent = '刷新中…'; }
  try {
    await loadRuntimeStatus();
    scheduleRuntimePoll();
  } finally {
    if (button) { button.disabled = false; button.textContent = '立即刷新'; }
  }
}

function stopRuntimePolling() {
  runtimePollGeneration += 1;
  clearTimeout(runtimePollTimer);
  runtimePollController?.abort();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopRuntimePolling();
});
window.addEventListener('pagehide', stopRuntimePolling);
