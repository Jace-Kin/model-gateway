'use strict';
// ============ 事件 Webhook 通知 ============
// 网关事件（熔断/降级/全链失败/额度耗尽）POST 到配置的 URL（飞书/Telegram/企业微信机器人等）。
// fire-and-forget：不阻塞请求链路，失败静默（只写网关日志）。
// 节流：同一事件键 10 分钟内只发一次，防止上游抖动刷屏。

const https = require('https');
const http = require('http');

let webhookUrl = '';
let minIntervalMs = 10 * 60 * 1000;
const lastSent = new Map();          // 事件键 → 上次发送时间

function configure(url, logger) {
  if (logger) this._log = logger;
  if (url === webhookUrl) return;
  webhookUrl = url || '';
  if (webhookUrl && this._log) this._log('📣 Webhook 通知已启用');
}

// event: 事件类型（ban / fallback / all_failed / quota）
// opts.key: 节流键（默认=event，建议 event:provider）；opts.force: 跳过节流
function send(event, title, body, opts = {}) {
  if (!webhookUrl) return false;
  const key = opts.key || event;
  const now = Date.now();
  // 惰性清理超过节流窗口的旧键，防止事件键无限增长
  for (const [k, ts] of lastSent) {
    if (now - ts >= minIntervalMs) lastSent.delete(k);
  }
  const last = lastSent.get(key) || 0;
  if (!opts.force && now - last < minIntervalMs) return false;
  lastSent.set(key, now);
  const payload = JSON.stringify({
    event, title, body: body || '',
    ts: new Date().toISOString(),
    source: 'model-gateway',
  });
  try {
    const u = new URL(webhookUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: 5000,
    }, () => {});
    req.on('error', (e) => { if (this._log) this._log(`📣 Webhook 发送失败: ${e.message}`); });
    req.on('timeout', () => req.destroy());
    req.end(payload);
    return true;
  } catch (e) {
    if (this._log) this._log(`📣 Webhook 配置无效: ${e.message}`);
    return false;
  }
}

module.exports = { configure, send };
