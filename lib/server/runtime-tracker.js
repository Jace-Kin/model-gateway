'use strict';

// In-memory request lifecycle tracking. Only normalized labels and counters are retained;
// request payloads, prompts, credentials, and error messages are never stored.

const DEFAULT_KIND = 'unknown';
const DEFAULT_PHASE = 'received';
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const SECRET_LABEL_PATTERN = /(?:^|[-_:])(?:sk|oat|rk|pk|xox[baprs])[-_]|secret|credential|password/i;

function normalizeLabel(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const label = value.trim();
  if (!LABEL_PATTERN.test(label) || SECRET_LABEL_PATTERN.test(label)) return fallback;
  return label;
}

function timestamp(value) {
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) throw new TypeError('运行时间点无效');
  return result;
}

function emptyCounters() {
  return {
    started: 0,
    finished: 0,
    aborted: 0,
    active: 0,
    success: 0,
    failure: 0,
    totalDurationMs: 0,
    maxDurationMs: 0,
  };
}

function ensureBucket(buckets, key) {
  if (!Object.prototype.hasOwnProperty.call(buckets, key)) buckets[key] = emptyCounters();
  return buckets[key];
}

function increment(bucket, key, value = 1) {
  bucket[key] += value;
}

class RuntimeTracker {
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.sequence = 0;
    this.requests = new Map();
    this.kinds = Object.create(null);
    this.phases = Object.create(null);
    this.counters = emptyCounters();
  }

  start(meta = {}, at = this.now()) {
    const startedAt = timestamp(at);
    const kind = normalizeLabel(meta.kind || meta.type, DEFAULT_KIND);
    const phase = normalizeLabel(meta.phase, DEFAULT_PHASE);
    const id = `r${++this.sequence}`;
    this.requests.set(id, { id, kind, phase, startedAt });

    increment(this.counters, 'started');
    increment(this.counters, 'active');
    increment(ensureBucket(this.kinds, kind), 'started');
    increment(ensureBucket(this.kinds, kind), 'active');
    increment(ensureBucket(this.phases, phase), 'started');
    increment(ensureBucket(this.phases, phase), 'active');
    return id;
  }

  setPhase(id, phase) {
    const request = this.requests.get(String(id));
    if (!request) return false;
    const nextPhase = normalizeLabel(phase, request.phase);
    if (nextPhase === request.phase) return true;
    const previousPhaseBucket = ensureBucket(this.phases, request.phase);
    const nextPhaseBucket = ensureBucket(this.phases, nextPhase);
    increment(previousPhaseBucket, 'active', -1);
    increment(nextPhaseBucket, 'active');
    request.phase = nextPhase;
    return true;
  }

  finish(id, details = {}, at = this.now()) {
    const request = this.requests.get(String(id));
    if (!request) return false;
    const finishedAt = timestamp(at);
    const durationMs = Math.max(0, finishedAt - request.startedAt);
    const ok = details?.ok !== false;
    this.requests.delete(request.id);

    increment(this.counters, 'active', -1);
    increment(this.counters, 'finished');
    increment(this.counters, ok ? 'success' : 'failure');
    increment(this.counters, 'totalDurationMs', durationMs);
    this.counters.maxDurationMs = Math.max(this.counters.maxDurationMs, durationMs);

    this._settleBucket(this.kinds, request.kind, ok, durationMs, 'finished');
    this._settleBucket(this.phases, request.phase, ok, durationMs, 'finished');
    return true;
  }

  abort(id, details = {}, at = this.now()) {
    const request = this.requests.get(String(id));
    if (!request) return false;
    const abortedAt = timestamp(at);
    const durationMs = Math.max(0, abortedAt - request.startedAt);
    this.requests.delete(request.id);

    increment(this.counters, 'active', -1);
    increment(this.counters, 'aborted');
    increment(this.counters, 'totalDurationMs', durationMs);
    this.counters.maxDurationMs = Math.max(this.counters.maxDurationMs, durationMs);
    this._settleBucket(this.kinds, request.kind, null, durationMs, 'aborted');
    this._settleBucket(this.phases, request.phase, null, durationMs, 'aborted');
    return true;
  }

  _settleBucket(buckets, label, ok, durationMs, event) {
    const bucket = ensureBucket(buckets, label);
    increment(bucket, 'active', -1);
    increment(bucket, event);
    if (ok != null) increment(bucket, ok ? 'success' : 'failure');
    increment(bucket, 'totalDurationMs', durationMs);
    bucket.maxDurationMs = Math.max(bucket.maxDurationMs, durationMs);
  }

  snapshot(at = this.now()) {
    const generatedAt = timestamp(at);
    const kind = {};
    const phase = {};
    let oldest = null;

    for (const [key, bucket] of Object.entries(this.kinds)) kind[key] = { ...bucket };
    for (const [key, bucket] of Object.entries(this.phases)) phase[key] = { ...bucket };
    for (const request of this.requests.values()) {
      const ageMs = Math.max(0, generatedAt - request.startedAt);
      if (!oldest || request.startedAt < oldest.startedAt || (request.startedAt === oldest.startedAt && request.id < oldest.requestId)) {
        oldest = {
          requestId: request.id,
          kind: request.kind,
          phase: request.phase,
          startedAt: request.startedAt,
          ageMs,
        };
      }
    }

    const completed = this.counters.success + this.counters.failure;
    return {
      generatedAt,
      active: this.requests.size,
      oldest,
      counters: {
        ...this.counters,
        averageDurationMs: completed ? Math.round(this.counters.totalDurationMs / completed) : 0,
      },
      kind,
      phase,
    };
  }
}

function createRuntimeTracker(options = {}) {
  return new RuntimeTracker(options);
}

const defaultTracker = new RuntimeTracker();

module.exports = {
  RuntimeTracker,
  createRuntimeTracker,
  start: defaultTracker.start.bind(defaultTracker),
  setPhase: defaultTracker.setPhase.bind(defaultTracker),
  finish: defaultTracker.finish.bind(defaultTracker),
  abort: defaultTracker.abort.bind(defaultTracker),
  snapshot: defaultTracker.snapshot.bind(defaultTracker),
  normalizeLabel,
  DEFAULT_KIND,
  DEFAULT_PHASE,
};
