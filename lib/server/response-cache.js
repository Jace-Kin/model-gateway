'use strict';

const crypto = require('crypto');

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 100;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

function makeCacheKey(spec, payload, token) {
  const { stream, ...rest } = payload;
  const scope = token && token.allowedModels && token.allowedModels.length
    ? { id: token.id, models: [...token.allowedModels].sort() }
    : 'master';
  return crypto.createHash('sha256').update(JSON.stringify({ spec, payload: rest, scope })).digest('hex');
}

class ResponseCache {
  constructor(options = {}) {
    this.getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({ gateway: {} });
    this.getGeneration = typeof options.getGeneration === 'function' ? options.getGeneration : () => null;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.maxEntries = options.maxEntries || CACHE_MAX;
    this.maxEntryBytes = options.maxEntryBytes || DEFAULT_MAX_ENTRY_BYTES;
    this.entries = new Map();
    this.stats = { hits: 0, misses: 0, stores: 0, expired: 0, evictions: 0, oversizeRejected: 0 };
  }

  get size() {
    return this.entries.size;
  }

  values() {
    return this.entries.values();
  }

  makeKey(spec, payload, token) {
    return makeCacheKey(spec, payload, token);
  }

  get(key) {
    const hit = this.entries.get(key);
    if (!hit) {
      this.stats.misses += 1;
      return null;
    }
    if (this.now() - hit.ts > CACHE_TTL_MS) {
      this.entries.delete(key);
      this.stats.expired += 1;
      this.stats.misses += 1;
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, hit);
    this.stats.hits += 1;
    return hit;
  }

  set(key, data, metadata) {
    const body = JSON.stringify(data);
    const config = this.getConfig();
    const maxBytes = config.gateway.maxCacheEntryBytes || DEFAULT_MAX_ENTRY_BYTES;
    const bytes = Buffer.byteLength(body);
    if (bytes > maxBytes) {
      this.stats.oversizeRejected += 1;
      return;
    }
    if (this.entries.size >= this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
      this.stats.evictions += 1;
    }
    this.entries.set(key, { ts: this.now(), data, body, bytes, ...metadata });
    this.stats.stores += 1;
  }

  clear() {
    this.entries.clear();
  }

  statsSnapshot() {
    return { ...this.stats };
  }

  snapshot() {
    const config = this.getConfig();
    const bytes = [...this.entries.values()].reduce((sum, item) => sum + (Buffer.byteLength(item.body || '') || 0), 0);
    const samples = this.stats.hits + this.stats.misses;
    return {
      enabled: config.gateway.cache !== false,
      size: this.entries.size,
      maxEntries: this.maxEntries,
      bytes,
      maxEntryBytes: config.gateway.maxCacheEntryBytes || DEFAULT_MAX_ENTRY_BYTES,
      ...this.stats,
      samples,
      hitRate: samples ? this.stats.hits / samples : null,
      generation: this.getGeneration(),
    };
  }
}

function createResponseCache(options) {
  return new ResponseCache(options);
}

module.exports = {
  CACHE_TTL_MS,
  CACHE_MAX,
  DEFAULT_MAX_ENTRY_BYTES,
  ResponseCache,
  createResponseCache,
  makeCacheKey,
};
