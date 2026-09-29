'use strict';

const DEFAULT_MAX_ENTRIES = 50;
const DEFAULT_MAX_ENTRY_BYTES = 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

function redactReplay(value, depth = 0) {
  if (depth > 6) return '[深度截断]';
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactReplay(item, depth + 1));
  if (!value || typeof value !== 'object') return value;

  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (/authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret/i.test(key)) {
      output[key] = '[REDACTED]';
    } else {
      output[key] = redactReplay(item, depth + 1);
    }
  }
  return output;
}

class ReplayStore {
  constructor(options = {}) {
    this.getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({ gateway: {} });
    this.maxEntries = options.maxEntries || DEFAULT_MAX_ENTRIES;
    this.entries = new Map();
    this.truncated = 0;
    this.evictions = 0;
  }

  get size() {
    return this.entries.size;
  }

  values() {
    return this.entries.values();
  }

  bytes() {
    return [...this.entries.values()].reduce((sum, item) => sum + (item.bytes || 0), 0);
  }

  available(timestamp) {
    return this.entries.has(Number(timestamp));
  }

  get(timestamp) {
    return this.entries.get(Number(timestamp));
  }

  store(timestamp, request, response) {
    const config = this.getConfig();
    if (!config.gateway.replay) return;

    const safeRequest = redactReplay(request);
    const safeResponse = redactReplay(response);
    let encoded = JSON.stringify({ request: safeRequest, response: safeResponse });
    const entryLimit = config.gateway.maxReplayEntryBytes || DEFAULT_MAX_ENTRY_BYTES;
    const totalLimit = config.gateway.maxReplayTotalBytes || DEFAULT_MAX_TOTAL_BYTES;
    let truncated = false;
    if (Buffer.byteLength(encoded) > entryLimit) {
      encoded = JSON.stringify({
        request: '[内容过大已截断]',
        response: String(response || '').slice(0, 1000),
        truncated: true,
      });
      truncated = true;
      this.truncated += 1;
    }

    const bytes = Buffer.byteLength(encoded);
    let totalBytes = this.bytes();
    while ((this.entries.size >= this.maxEntries || totalBytes + bytes > totalLimit) && this.entries.size) {
      const oldest = this.entries.keys().next().value;
      totalBytes -= this.entries.get(oldest)?.bytes || 0;
      this.entries.delete(oldest);
      this.evictions += 1;
    }
    if (bytes <= totalLimit) {
      this.entries.set(timestamp, { request: safeRequest, response: safeResponse, bytes, truncated });
    }
  }

  snapshot() {
    const config = this.getConfig();
    return {
      enabled: !!config.gateway.replay,
      entries: this.entries.size,
      maxEntries: this.maxEntries,
      bytes: this.bytes(),
      maxTotalBytes: config.gateway.maxReplayTotalBytes || DEFAULT_MAX_TOTAL_BYTES,
      truncatedEntries: this.truncated,
      evictions: this.evictions,
      retention: 'memory',
      streamReplaySupported: true,
    };
  }
}

function createReplayStore(options) {
  return new ReplayStore(options);
}

module.exports = {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_ENTRY_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  ReplayStore,
  createReplayStore,
  redactReplay,
};
