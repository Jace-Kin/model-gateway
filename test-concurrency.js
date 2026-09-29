'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Semaphore, ReservationCursor } = require('./lib/concurrency');

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('Semaphore serializes queued acquire calls and each release handle is one-shot', async () => {
  const semaphore = new Semaphore(1, 2);
  const first = await semaphore.acquire();
  let secondSettled = false;
  let thirdSettled = false;
  const secondPromise = semaphore.acquire().then((release) => {
    secondSettled = true;
    return release;
  });
  const thirdPromise = semaphore.acquire().then((release) => {
    thirdSettled = true;
    return release;
  });

  await tick();
  assert.equal(semaphore.active, 1);
  assert.equal(semaphore.queue.length, 2);
  assert.equal(secondSettled, false);
  assert.equal(thirdSettled, false);

  first();
  first();
  first();
  await tick();
  assert.equal(secondSettled, true);
  assert.equal(thirdSettled, false, 'duplicate release must not grant an additional queued request');
  assert.equal(semaphore.active, 1);

  const second = await secondPromise;
  second();
  second();
  const third = await thirdPromise;
  assert.equal(semaphore.active, 1);
  third();
  assert.equal(semaphore.active, 0);
  assert.equal(semaphore.queue.length, 0);
});

test('tryAcquire releases are idempotent and the queue limit rejects excess waiters', async () => {
  const semaphore = new Semaphore(1, 1);
  const release = semaphore.tryAcquire();
  assert.ok(release);
  assert.equal(semaphore.active, 1);

  const queued = semaphore.acquire();
  await assert.rejects(semaphore.acquire(), /请求队列已满/);

  release();
  release();
  assert.equal(semaphore.active, 1);
  assert.equal(semaphore.queue.length, 0);

  const queuedRelease = await queued;
  queuedRelease();
  assert.equal(semaphore.active, 0);
  const next = semaphore.tryAcquire();
  assert.ok(next);
  next();
  assert.equal(semaphore.active, 0);
});

test('ReservationCursor spaces reservations independently and reset restores the schedule', () => {
  const cursor = new ReservationCursor(() => 1000);
  assert.equal(cursor.reserve('alpha', 100), 1000);
  assert.equal(cursor.reserve('alpha', 100), 1100);
  assert.equal(cursor.reserve('alpha', 100), 1200);
  assert.equal(cursor.reserve('beta', 25), 1000);
  assert.equal(cursor.reserve('alpha', 100), 1300);

  cursor.reset();
  assert.equal(cursor.reserve('alpha', 100), 1000);
});
