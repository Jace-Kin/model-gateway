'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ArchiveError,
  buildArchivePlan,
  applyArchive,
  verifyArchive,
  restoreArchive,
  calculateArchiveHash,
  wrapDataKey,
  unwrapDataKey,
} = require('./lib/crypto-archive');
const archiveCli = require('./scripts/archive-sensitive-artifacts');
const verifyCli = require('./scripts/verify-sensitive-artifacts');

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-crypto-archive-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function write(root, relativePath, content) {
  const absolute = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  return absolute;
}

function makeArchive(t, keyMode, passphrase) {
  const base = tempDir(t);
  const root = path.join(base, 'project');
  const archive = path.join(base, 'archive');
  fs.mkdirSync(root);
  const secret = 'test-rotation-key-123456789';
  write(root, 'config/credentials.json', JSON.stringify({ apiKey: secret, enabled: true }));
  write(root, 'config/copy.json', JSON.stringify({ apiKey: secret, enabled: true }));
  write(root, 'notes/runtime.txt', 'archive payload that must authenticate');
  const sources = ['config/credentials.json', 'config/copy.json', 'notes/runtime.txt'];
  const plan = buildArchivePlan({ root, sources, keyMode });
  const result = applyArchive({
    root,
    sources,
    keyMode,
    passphrase,
    archiveDirectory: archive,
    expectedPlanHash: plan.planHash,
  });
  return { base, root, archive, sources, plan, result, secret };
}

function archiveError(action, code) {
  return assert.throws(action, (error) => error instanceof ArchiveError && error.code === code);
}

test('content-addressed plan is deterministic and expected hash is enforced before writing', (t) => {
  const { base, root, sources } = makeArchive(t, 'passphrase', 'offline-test-passphrase');
  const first = buildArchivePlan({ root, sources, keyMode: 'passphrase' });
  const second = buildArchivePlan({ root, sources: [...sources].reverse(), keyMode: 'passphrase' });
  assert.equal(first.planHash, second.planHash);

  const rejected = path.join(base, 'rejected-archive');
  archiveError(() => applyArchive({
    root,
    sources,
    keyMode: 'passphrase',
    passphrase: 'offline-test-passphrase',
    archiveDirectory: rejected,
    expectedPlanHash: '0'.repeat(64),
  }), 'HASH_MISMATCH');
  assert.equal(fs.existsSync(rejected), false);
  assert.equal(fs.readdirSync(base).some((name) => name.startsWith('.tmp-')), false);
});

test('passphrase archive de-duplicates content, uses per-blob GCM parameters, and restores atomically', (t) => {
  const passphrase = 'offline-test-passphrase';
  const { root, archive, sources, result, secret } = makeArchive(t, 'passphrase', passphrase);
  const manifest = JSON.parse(fs.readFileSync(path.join(archive, 'manifest.json'), 'utf8'));
  const serializedManifest = JSON.stringify(manifest);

  assert.equal(manifest.files.length, 3);
  assert.equal(manifest.blobs.length, 2);
  assert.equal(new Set(manifest.blobs.map((blob) => blob.nonce)).size, manifest.blobs.length);
  assert.equal(new Set(manifest.blobs.map((blob) => blob.tag)).size, manifest.blobs.length);
  for (const file of manifest.files) {
    const blobPath = path.join(archive, 'blobs', `${file.blob}.bin`);
    assert.equal(fs.existsSync(blobPath), true);
  }
  assert.equal(serializedManifest.includes(secret), false);
  assert.equal(serializedManifest.includes(passphrase), false);
  assert.equal(result.archiveHash, calculateArchiveHash(archive));
  assert.equal(verifyArchive(archive, { passphrase, expectedArchiveHash: result.archiveHash }).valid, true);
  archiveError(() => verifyArchive(archive, { passphrase, expectedArchiveHash: '0'.repeat(64) }), 'HASH_MISMATCH');

  const restored = path.join(path.dirname(archive), 'restored');
  const restoreResult = restoreArchive(archive, { outputDirectory: restored, passphrase, expectedArchiveHash: result.archiveHash });
  assert.equal(restoreResult.restored, true);
  for (const source of sources) {
    assert.deepEqual(fs.readFileSync(path.join(root, ...source.split('/'))), fs.readFileSync(path.join(restored, ...source.split('/'))));
  }
  archiveError(() => restoreArchive(archive, { outputDirectory: restored, passphrase }), 'OUTPUT_EXISTS');
});

test('passphrase wrong key, ciphertext tampering, and wrapped-key tampering all fail closed', (t) => {
  const passphrase = 'offline-test-passphrase';
  const first = makeArchive(t, 'passphrase', passphrase);
  const second = makeArchive(t, 'passphrase', passphrase);

  archiveError(() => verifyArchive(first.archive, { passphrase: 'wrong-offline-passphrase' }), 'KEY_UNWRAP_FAILED');
  archiveError(() => restoreArchive(first.archive, { outputDirectory: path.join(first.base, 'wrong-key'), passphrase: 'wrong-offline-passphrase' }), 'KEY_UNWRAP_FAILED');
  assert.equal(fs.existsSync(path.join(first.base, 'wrong-key')), false);

  const ciphertextPath = path.join(second.archive, 'blobs', `${JSON.parse(fs.readFileSync(path.join(second.archive, 'manifest.json'), 'utf8')).blobs[0].id}.bin`);
  const ciphertext = fs.readFileSync(ciphertextPath);
  ciphertext[0] ^= 1;
  fs.writeFileSync(ciphertextPath, ciphertext);
  archiveError(() => verifyArchive(second.archive, { passphrase }), 'BLOB_AUTH_FAILED');

  const third = makeArchive(t, 'passphrase', passphrase);
  const manifestPath = path.join(third.archive, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const protectedKey = Buffer.from(manifest.keyWrap.protectedKey, 'base64');
  protectedKey[0] ^= 1;
  manifest.keyWrap.protectedKey = protectedKey.toString('base64');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  archiveError(() => verifyArchive(third.archive, { passphrase }), 'KEY_UNWRAP_FAILED');
});

test('DPAPI CurrentUser wraps and unwraps a data key, and archive verification rejects tampering', { skip: process.platform !== 'win32' }, (t) => {
  const dataKey = crypto.randomBytes(32);
  const keyWrap = wrapDataKey(dataKey, { keyMode: 'dpapi' });
  assert.equal(keyWrap.type, 'dpapi-current-user');
  assert.equal(keyWrap.protectedKey.includes(dataKey.toString('base64')), false);
  assert.deepEqual(unwrapDataKey(keyWrap), dataKey);

  const first = makeArchive(t, 'dpapi');
  assert.equal(verifyArchive(first.archive).valid, true);
  const second = makeArchive(t, 'dpapi');
  const blobPath = path.join(second.archive, 'blobs', `${JSON.parse(fs.readFileSync(path.join(second.archive, 'manifest.json'), 'utf8')).blobs[0].id}.bin`);
  const ciphertext = fs.readFileSync(blobPath);
  ciphertext[0] ^= 1;
  fs.writeFileSync(blobPath, ciphertext);
  archiveError(() => verifyArchive(second.archive), 'BLOB_AUTH_FAILED');
});

test('archive and verify CLIs support dry-run, apply, expected hashes, verify, and restore', (t) => {
  const base = tempDir(t);
  const root = path.join(base, 'project');
  const archive = path.join(base, 'archive');
  const restored = path.join(base, 'restored');
  fs.mkdirSync(root);
  write(root, 'config.json', '{"apiKey":"test-rotation-key-123456789"}');

  const stdout = [];
  const stderr = [];
  const io = { stdout: { write: (value) => stdout.push(value) }, stderr: { write: (value) => stderr.push(value) } };
  assert.equal(archiveCli.main(['dry-run', '--root', root, '--input', 'config.json', '--key-mode', 'passphrase'], io), 0);
  const plan = JSON.parse(stdout.join(''));
  assert.match(plan.planHash, /^[a-f0-9]{64}$/);

  const previous = process.env[archiveCli.PASSPHRASE_ENV];
  process.env[archiveCli.PASSPHRASE_ENV] = 'offline-test-passphrase';
  t.after(() => {
    if (previous == null) delete process.env[archiveCli.PASSPHRASE_ENV];
    else process.env[archiveCli.PASSPHRASE_ENV] = previous;
  });

  stdout.length = 0;
  assert.equal(archiveCli.main([
    'apply', '--root', root, '--input', 'config.json', '--key-mode', 'passphrase',
    '--archive', archive, '--expected-plan-hash', plan.planHash,
  ], io), 0);
  const applied = JSON.parse(stdout.join(''));
  assert.match(applied.archiveHash, /^[a-f0-9]{64}$/);

  assert.equal(verifyCli.main(['verify', '--archive', archive, '--expected-archive-hash', applied.archiveHash], io), 0);
  assert.equal(verifyCli.main(['restore', '--archive', archive, '--output', restored, '--expected-archive-hash', applied.archiveHash], io), 0);
  assert.deepEqual(fs.readFileSync(path.join(restored, 'config.json')), fs.readFileSync(path.join(root, 'config.json')));
  assert.equal(stderr.join(''), '');
});
