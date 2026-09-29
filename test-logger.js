'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLogger } = require('./lib/logger');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-logger-'));
}

test('createLogger writes BOM-free UTF-8 lines and rotates only between lines', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logPath = path.join(dir, 'gateway.log');
  const logger = createLogger({
    logPath,
    maxBytes: 50,
    keep: 2,
    stdout: false,
    stderr: false,
    timestamp: () => '2026-09-25T00:00:00.000Z',
  });
  logger.info('第一行');
  logger.info('second line');
  logger.info('third line');
  const current = fs.readFileSync(logPath);
  assert.equal(current[0] === 0xef && current[1] === 0xbb && current[2] === 0xbf, false);
  assert.match(current.toString('utf8'), /third line/);
  assert.equal(fs.readFileSync(`${logPath}.1`, 'utf8').includes('second line'), true);
  assert.equal(fs.existsSync(`${logPath}.2`), false);
  assert.equal(logger.health().rotations, 1);
  assert.equal(logger.close().closed, true);
});

test('createLogger reports a filesystem failure only once and exposes health', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings = [];
  const logger = createLogger({
    logPath: dir,
    stdout: false,
    stderr: { write: (text) => warnings.push(text) },
  });
  assert.equal(logger.info('one'), false);
  assert.equal(logger.info('two'), false);
  assert.equal(warnings.length, 1);
  const health = logger.health();
  assert.equal(health.ok, false);
  assert.equal(health.writeErrors, 1);
  assert.match(health.lastError, /日志|失败|EPERM|EISDIR|is a directory/i);
});
