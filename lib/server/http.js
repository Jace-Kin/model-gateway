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
  const text = JSON.stringify(value);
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
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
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

module.exports = { jsonHeaders, json, readBody, maskKey, safeEqual, isLocal };
