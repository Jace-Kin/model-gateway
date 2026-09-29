'use strict';

// Persistence write-health accumulator. Error text and file paths are deliberately discarded.

const DEFAULT_STALE_AFTER_MS = 5 * 60 * 1000;

function nowTimestamp(value) {
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) throw new TypeError('持久化健康时间无效');
  return result;
}

function errorCode(error) {
  const raw = typeof error === 'string'
    ? error
    : error && typeof error.code === 'string'
      ? error.code
      : null;
  if (!raw) return null;
  const normalized = raw.trim().toUpperCase();
  return /^[A-Z0-9_.-]{1,48}$/.test(normalized) ? normalized : 'PERSISTENCE_ERROR';
}

function nonnegative(value) {
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}

class PersistenceHealth {
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.staleAfterMs = nonnegative(options.staleAfterMs);
    if (this.staleAfterMs == null || this.staleAfterMs <= 0) this.staleAfterMs = DEFAULT_STALE_AFTER_MS;
    this.state = {
      attempts: 0,
      successes: 0,
      failures: 0,
      consecutiveFailures: 0,
      pending: 0,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastLatencyMs: null,
      lastErrorCode: null,
    };
  }

  begin(at = this.now()) {
    const timestamp = nowTimestamp(at);
    this.state.pending += 1;
    this.state.lastAttemptAt = timestamp;
    return timestamp;
  }

  recordSuccess(details = {}, at = this.now()) {
    const timestamp = nowTimestamp(at);
    const pending = Math.max(0, this.state.pending - 1);
    this.state.pending = pending;
    this.state.attempts += 1;
    this.state.successes += 1;
    this.state.consecutiveFailures = 0;
    this.state.lastAttemptAt = timestamp;
    this.state.lastSuccessAt = timestamp;
    this.state.lastLatencyMs = nonnegative(details?.latencyMs) ?? (details?.startedAt == null ? null : Math.max(0, timestamp - Number(details.startedAt)));
    this.state.lastErrorCode = null;
    return this.snapshot(timestamp);
  }

  recordFailure(error, details = {}, at = this.now()) {
    const timestamp = nowTimestamp(at);
    this.state.pending = Math.max(0, this.state.pending - 1);
    this.state.attempts += 1;
    this.state.failures += 1;
    this.state.consecutiveFailures += 1;
    this.state.lastAttemptAt = timestamp;
    this.state.lastFailureAt = timestamp;
    this.state.lastLatencyMs = nonnegative(details?.latencyMs) ?? (details?.startedAt == null ? null : Math.max(0, timestamp - Number(details.startedAt)));
    this.state.lastErrorCode = errorCode(error);
    return this.snapshot(timestamp);
  }

  snapshot(at = this.now()) {
    const timestamp = nowTimestamp(at);
    const healthReference = this.state.lastSuccessAt ?? this.state.lastAttemptAt;
    const ageMs = healthReference == null ? null : Math.max(0, timestamp - healthReference);
    const stale = healthReference != null && ageMs >= this.staleAfterMs;
    let status = 'unknown';
    if (this.state.failures > 0 && this.state.successes === 0) status = 'error';
    else if (this.state.lastFailureAt != null && this.state.lastFailureAt > (this.state.lastSuccessAt || 0)) status = 'error';
    else if (this.state.lastSuccessAt != null) status = stale ? 'stale' : 'ok';
    else if (this.state.lastAttemptAt != null) status = stale ? 'stale' : 'pending';

    return {
      generatedAt: timestamp,
      status,
      healthy: status !== 'error' && !stale,
      stale,
      staleAfterMs: this.staleAfterMs,
      ageMs,
      ...this.state,
    };
  }
}

function createPersistenceHealth(options = {}) {
  return new PersistenceHealth(options);
}

module.exports = {
  PersistenceHealth,
  createPersistenceHealth,
  DEFAULT_STALE_AFTER_MS,
};
