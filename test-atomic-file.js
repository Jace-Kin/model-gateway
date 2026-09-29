'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWriteFile, atomicWriteJson, sha256File } = require('./lib/atomic-file');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-atomic-'));
}

test('atomicWriteFile writes UTF-8 content and leaves no temporary files', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'nested', 'message.txt');
  atomicWriteFile(target, '你好\n', { encoding: 'utf8' });
  assert.equal(fs.readFileSync(target, 'utf8'), '你好\n');
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['message.txt']);
});

test('atomicWriteJson replaces existing content and sha256File matches bytes', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'state.json');
  atomicWriteJson(target, { first: true });
  atomicWriteJson(target, { second: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { second: true });
  const expected = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
  assert.equal(sha256File(target), expected);
});

test('atomicWriteFile adds path and operation context to filesystem errors', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, 'not-a-directory');
  fs.writeFileSync(blocker, 'x');
  const target = path.join(blocker, 'child.txt');
  assert.throws(() => atomicWriteFile(target, 'x'), (error) => {
    assert.match(error.message, /原子写入/);
    assert.match(error.message, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(error.path, path.resolve(target));
    return true;
  });
});
