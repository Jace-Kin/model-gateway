'use strict';

const crypto = require('crypto');
const zlib = require('zlib');

// 超过该字节数的 JSON 响应在客户端支持时启用 gzip（catalog 等大响应通常压缩 6-10 倍）。
const GZIP_MIN_BYTES = 1024;

function acceptsGzip(req) {
  const accept = String(req?.headers?.['accept-encoding'] || '');
  return /(?:^|,)\s*(?:gzip|\*)\s*(?:;|,|$)/i.test(accept) && !/(?:^|,)\s*gzip\s*q=0(?:\.0+)?\s*(?:;|,|$)/i.test(accept);
}

function jsonHeaders(res) {
  const adminNoStore = res.req?.url?.startsWith('/admin/api/');
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(adminNoStore ? { 'Cache-Control': 'no-store' } : {}),
  };
}

function json(res, status, value) {
  // 统一 admin 错误结构：{ error: '字符串' } → { error: { message: '字符串' } }（与 /v1 一致）。
  // 前端在 api() 入口做反向归一化，既有业务代码无需改动。
  const url = String(res?.req?.url || '');
  let bodyValue = value;
  if (url.startsWith('/admin/') && bodyValue && typeof bodyValue === 'object' && typeof bodyValue.error === 'string') {
    bodyValue = { ...bodyValue, error: { message: bodyValue.error } };
  }
  const text = JSON.stringify(bodyValue);
  const req = res.req;
  if (Buffer.byteLength(text) >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    const compressed = zlib.gzipSync(Buffer.from(text), { level: 6 });
    res.writeHead(status, { ...jsonHeaders(res), 'Content-Encoding': 'gzip', 'Content-Length': compressed.length, Vary: 'Accept-Encoding' });
    res.end(compressed);
    return;
  }
  res.writeHead(status, jsonHeaders(res));
  res.end(text);
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => resolve(Buffer.concat(chunks));
    const onError = (error) => reject(error);
    // 客户端在 body 传输中断开时，Node 可能只触发 aborted/close 而不触发 error，
    // 不监听会让 readBody 的 Promise 永久挂起（请求卡死、runtime 显示 stuck）。
    const onAborted = () => reject(new Error('请求体读取被客户端中断'));
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', cleanup);
    };
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(arg);
    };
    req.on('data', (c) => { if (!settled) onData(c); });
    req.on('end', () => finish(onEnd));
    req.on('error', (e) => finish(onError, e));
    req.on('aborted', () => finish(onAborted));
    req.on('close', () => { if (!settled) finish(onError, new Error('请求体读取连接关闭')); });
  });
}

// 读取并解析 JSON 请求体。解析失败时直接抛出 JSON.parse 的原始错误（调用方按原有语义处理）。
// options.allowEmpty=true 时，空请求体视为空对象（兼容个别允许空体的端点）。
async function readJsonBody(req, limit = 20 * 1024 * 1024, options = {}) {
  const text = (await readBody(req, limit)).toString('utf-8');
  if (options.allowEmpty && !text.trim()) return {};
  return JSON.parse(text);
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 10) return key.slice(0, 3) + '****';
  return key.slice(0, 6) + '****' + key.slice(-4);
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ''));
  const rightBuffer = Buffer.from(String(right || ''));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function isLocal(req) {
  const address = req.socket.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address === 'localhost';
}

module.exports = { jsonHeaders, json, readBody, readJsonBody, maskKey, safeEqual, isLocal };
