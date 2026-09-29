'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildRotationReport,
  credentialFingerprint,
  priorityFor,
  main,
} = require('./scripts/generate-provider-key-rotation-report');

const ALLOWED_FIELDS = ['channel', 'credentialType', 'history', 'inUse', 'priority', 'steps'];

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-rotation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
  return filePath;
}

test('rotation report classifies current and historical credentials without exposing values or hashes', (t) => {
  const directory = tempDir(t);
  const currentFile = writeJson(path.join(directory, 'current.json'), {
    providers: [{
      name: 'alpha-channel',
      apiKey: 'test-current-rotation-key-123456789',
      keys: ['test-shared-rotation-key-123456789', 'test-new-rotation-key-123456789'],
    }],
    gateway: { apiKey: 'test-gateway-rotation-key-123456789', adminToken: 'test-admin-rotation-key-123456789' },
    tokens: [{ key: 'test-client-rotation-key-123456789' }],
  });
  const historyFile = writeJson(path.join(directory, 'history.json'), {
    providers: [{
      name: 'alpha-channel',
      keys: ['test-shared-rotation-key-123456789', 'test-old-rotation-key-123456789'],
    }],
  });

  const report = buildRotationReport({ currentFiles: [currentFile], historyFiles: [historyFile] });
  assert.equal(report.length, 7);
  for (const entry of report) assert.deepEqual(Object.keys(entry), ALLOWED_FIELDS);

  const shared = report.find((entry) => entry.channel === 'alpha-channel' && entry.credentialType === 'api-key' && entry.inUse && entry.history);
  assert.equal(shared.priority, 'P0');
  assert.ok(shared.steps.length >= 3);

  const currentOnly = report.find((entry) => entry.channel === 'alpha-channel' && entry.credentialType === 'api-key' && entry.inUse && !entry.history);
  assert.equal(currentOnly.priority, 'P1');
  const historicalOnly = report.find((entry) => entry.channel === 'alpha-channel' && entry.credentialType === 'api-key' && !entry.inUse && entry.history);
  assert.equal(historicalOnly.priority, 'P2');

  const serialized = JSON.stringify(report);
  for (const secret of [
    'test-current-rotation-key-123456789',
    'test-shared-rotation-key-123456789',
    'test-new-rotation-key-123456789',
    'test-old-rotation-key-123456789',
    'test-gateway-rotation-key-123456789',
    'test-admin-rotation-key-123456789',
    'test-client-rotation-key-123456789',
    credentialFingerprint('alpha-channel', 'api-key', 'test-shared-rotation-key-123456789'),
  ]) assert.equal(serialized.includes(secret), false);
  assert.doesNotMatch(serialized, /[a-f0-9]{64}/i);
});

test('report CLI emits only the six allowed fields and returns no credential material', (t) => {
  const directory = tempDir(t);
  const currentFile = writeJson(path.join(directory, 'current.json'), {
    providers: [{ name: 'beta-channel', apiKey: 'test-beta-rotation-key-123456789' }],
  });
  const stdout = [];
  const stderr = [];
  const io = { stdout: { write: (value) => stdout.push(value) }, stderr: { write: (value) => stderr.push(value) } };
  assert.equal(main(['--config', currentFile, '--history-root', path.join(directory, 'empty-history')], io), 0);
  const report = JSON.parse(stdout.join(''));
  assert.equal(report.length, 1);
  assert.deepEqual(Object.keys(report[0]), ALLOWED_FIELDS);
  assert.equal(report[0].channel, 'beta-channel');
  assert.equal(report[0].history, false);
  assert.equal(report[0].inUse, true);
  assert.equal(report[0].priority, 'P1');
  assert.equal(stdout.join('').includes('test-beta-rotation-key-123456789'), false);
  assert.equal(stderr.join(''), '');
});

test('priority policy is deterministic', () => {
  assert.equal(priorityFor(true, true), 'P0');
  assert.equal(priorityFor(true, false), 'P1');
  assert.equal(priorityFor(false, true), 'P2');
  assert.equal(priorityFor(false, false), 'P3');
});
