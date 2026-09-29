'use strict';

class Semaphore {
  constructor(max = 1, maxQueue = Infinity) {
    this.max = Math.max(1, Number(max) || 1);
    this.maxQueue = maxQueue === Infinity ? Infinity : Math.max(0, Number(maxQueue) || 0);
    this.active = 0;
    this.queue = [];
  }

  _createRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  acquire() {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(this._createRelease());
    }
    if (this.queue.length >= this.maxQueue) return Promise.reject(new Error('请求队列已满'));
    return new Promise((resolve, reject) => this.queue.push({ resolve, reject }));
  }

  release() {
    if (this.active > 0) this.active--;
    const next = this.queue.shift();
    if (next) {
      this.active++;
      next.resolve(this._createRelease());
    }
  }

  tryAcquire() {
    if (this.active >= this.max) {
      this.rejected = (this.rejected || 0) + 1;
      return null;
    }
    this.active++;
    return this._createRelease();
  }

  snapshot() {
    return { active: this.active, max: this.max, queued: this.queue.length, rejected: this.rejected || 0 };
  }
}

class ReservationCursor {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.nextAt = new Map();
  }

  reserve(name, minIntervalMs = 0) {
    const interval = Math.max(0, Number(minIntervalMs) || 0);
    const now = this.now();
    const earliest = this.nextAt.get(name) || 0;
    const at = Math.max(now, earliest);
    this.nextAt.set(name, at + interval);
    return at;
  }

  reset() { this.nextAt.clear(); }
  snapshot() {
    const now = this.now();
    const waits = [...this.nextAt.values()].map((at) => Math.max(0, at - now));
    return { scheduled: this.nextAt.size, waiting: waits.filter((ms) => ms > 0).length, oldestWaitMs: Math.max(0, ...waits) };
  }
}

const globalSemaphore = new Semaphore(64, 512);
const providerSemaphores = new Map();

function providerLimiter(name, maxConcurrent = 4, maxQueue = 32) {
  let limiter = providerSemaphores.get(name);
  if (!limiter) {
    limiter = new Semaphore(maxConcurrent, maxQueue);
    providerSemaphores.set(name, limiter);
  }
  return limiter;
}

module.exports = { Semaphore, ReservationCursor, globalSemaphore, providerLimiter, providerSemaphores };
