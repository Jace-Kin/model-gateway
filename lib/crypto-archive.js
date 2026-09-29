'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PLAN_SCHEMA = 'model-gateway-sensitive-archive-plan';
const ARCHIVE_SCHEMA = 'model-gateway-sensitive-archive';
const ARCHIVE_VERSION = 1;
const CIPHER = 'AES-256-GCM';
const DATA_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 16;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const DPAPI_ENTROPY = Buffer.from('model-gateway-sensitive-archive:v1:dpapi-current-user', 'utf8');
const KEY_AAD_PREFIX = 'model-gateway-sensitive-archive\0key-wrap\0';
const BLOB_AAD_PREFIX = 'model-gateway-sensitive-archive\0blob\0';

class ArchiveError extends Error {
  constructor(message, code = 'ARCHIVE_ERROR') {
    super(message);
    this.name = 'ArchiveError';
    this.code = code;
  }
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function normalizeRelativePath(value) {
  const normalized = toPosix(path.normalize(String(value || '').trim())).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.' || path.isAbsolute(normalized) || /(^|\/)\.\.(\/|$)/.test(normalized)) {
    throw new ArchiveError('归档路径必须是项目内的相对路径', 'INVALID_PATH');
  }
  return normalized;
}

function resolveInside(root, relativePath) {
  const normalized = normalizeRelativePath(relativePath);
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(absoluteRoot, ...normalized.split('/'));
  const relative = path.relative(absoluteRoot, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ArchiveError('归档路径越过项目根目录', 'INVALID_PATH');
  }
  return { absolute, relative: normalized };
}

function assertRegularFile(filePath) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) throw new ArchiveError(`输入不是普通文件: ${toPosix(filePath)}`, 'INVALID_INPUT');
  return stat;
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashObject(value) {
  return sha256(Buffer.from(canonicalJson(value), 'utf8'));
}

function normalizeExpectedHash(value, label) {
  const normalized = String(value || '').trim().toLowerCase().replace(/^sha256[:=]/, '');
  if (!/^[a-f0-9]{64}$/.test(normalized)) throw new ArchiveError(`${label} 必须是 SHA-256 十六进制摘要`, 'INVALID_HASH');
  return normalized;
}

function assertExpectedHash(actual, expected, label) {
  if (expected == null) return;
  const normalized = normalizeExpectedHash(expected, label);
  if (!crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(normalized, 'hex'))) {
    throw new ArchiveError(`${label} 不匹配`, 'HASH_MISMATCH');
  }
}

function expandSourcePaths(root, sources) {
  const expanded = new Set();
  for (const source of sources) {
    const relative = normalizeRelativePath(source);
    const { absolute } = resolveInside(root, relative);
    let stat;
    try { stat = fs.lstatSync(absolute); }
    catch (error) {
      if (error.code === 'ENOENT') throw new ArchiveError(`输入不存在: ${relative}`, 'MISSING_INPUT');
      throw error;
    }
    if (stat.isSymbolicLink()) throw new ArchiveError(`输入不能是符号链接: ${relative}`, 'INVALID_INPUT');
    if (stat.isFile()) { expanded.add(relative); continue; }
    if (!stat.isDirectory()) throw new ArchiveError(`输入必须是普通文件或目录: ${relative}`, 'INVALID_INPUT');
    const stack = [absolute];
    while (stack.length) {
      const directory = stack.pop();
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const child = path.join(directory, entry.name);
        const childRelative = toPosix(path.relative(path.resolve(root), child));
        if (entry.isSymbolicLink()) throw new ArchiveError(`输入目录包含符号链接: ${childRelative}`, 'INVALID_INPUT');
        if (entry.isDirectory()) stack.push(child);
        else if (entry.isFile()) expanded.add(childRelative);
        else throw new ArchiveError(`输入包含不支持的文件类型: ${childRelative}`, 'INVALID_INPUT');
      }
    }
  }
  return [...expanded].sort();
}

function buildArchivePlan({ root, sources, keyMode = 'dpapi' }) {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new ArchiveError('至少需要一个输入文件', 'INVALID_INPUT');
  }
  if (!['dpapi', 'passphrase'].includes(keyMode)) {
    throw new ArchiveError('keyMode 必须是 dpapi 或 passphrase', 'INVALID_KEY_MODE');
  }
  const uniqueSources = expandSourcePaths(root, sources);
  const entries = uniqueSources.map((relativePath) => {
    const { absolute } = resolveInside(root, relativePath);
    let stat;
    try {
      stat = assertRegularFile(absolute);
    } catch (error) {
      if (error.code === 'ENOENT') throw new ArchiveError(`输入文件不存在: ${relativePath}`, 'MISSING_INPUT');
      throw error;
    }
    const content = fs.readFileSync(absolute);
    return { path: relativePath, bytes: content.length, contentHash: sha256(content) };
  });
  const plan = {
    schema: PLAN_SCHEMA,
    version: ARCHIVE_VERSION,
    cipher: CIPHER,
    keyMode,
    sources: entries,
  };
  return { ...plan, planHash: hashObject(plan) };
}

function atomicWriteFile(filePath, data) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, data);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, filePath);
  } catch (error) {
    if (descriptor != null) fs.closeSync(descriptor);
    try { fs.rmSync(temporary, { force: true }); } catch (_) { /* best effort cleanup */ }
    throw error;
  }
}

function powershellDpapi(operation, data) {
  if (process.platform !== 'win32') {
    throw new ArchiveError('DPAPI CurrentUser 仅支持 Windows', 'DPAPI_UNAVAILABLE');
  }
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$ProgressPreference = "SilentlyContinue"',
    'Add-Type -AssemblyName System.Security',
    '$operation = $env:MODEL_GATEWAY_DPAPI_OPERATION',
    '$bytes = [Convert]::FromBase64String($env:MODEL_GATEWAY_DPAPI_PAYLOAD)',
    '$entropy = [Text.Encoding]::UTF8.GetBytes("model-gateway-sensitive-archive:v1:dpapi-current-user")',
    'if ($operation -eq "protect") { $result = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser) } elseif ($operation -eq "unprotect") { $result = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser) } else { throw "Unsupported DPAPI operation" }',
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join('; ');
  const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', encodedScript,
  ], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    timeout: 120000,
    env: {
      ...process.env,
      MODEL_GATEWAY_DPAPI_OPERATION: operation,
      MODEL_GATEWAY_DPAPI_PAYLOAD: data.toString('base64'),
    },
  });
  if (result.error || result.status !== 0) {
    throw new ArchiveError('DPAPI CurrentUser 操作失败', 'DPAPI_FAILED');
  }
  const output = Buffer.from(String(result.stdout || '').trim(), 'base64');
  if (output.length === 0 || output.length > 1024 * 1024) throw new ArchiveError('DPAPI CurrentUser 返回了无效数据', 'DPAPI_FAILED');
  return output;
}

function keyAad(keyWrap) {
  if (keyWrap.type === 'dpapi-current-user') {
    return Buffer.from(`${KEY_AAD_PREFIX}dpapi-current-user`, 'utf8');
  }
  return Buffer.from(`${KEY_AAD_PREFIX}passphrase\0${keyWrap.salt}`, 'utf8');
}

function wrapDataKey(dataKey, { keyMode, passphrase }) {
  if (keyMode === 'dpapi') {
    return {
      type: 'dpapi-current-user',
      algorithm: 'ProtectedData.CurrentUser',
      protectedKey: powershellDpapi('protect', dataKey).toString('base64'),
    };
  }
  if (keyMode === 'passphrase') {
    const pass = Buffer.from(String(passphrase || ''), 'utf8');
    if (pass.length < 8) {
      throw new ArchiveError('passphrase 至少需要 8 个 UTF-8 字节', 'INVALID_PASSPHRASE');
    }
    const salt = crypto.randomBytes(SALT_BYTES);
    const derived = crypto.scryptSync(pass, salt, DATA_KEY_BYTES, SCRYPT);
    try {
      const nonce = crypto.randomBytes(NONCE_BYTES);
      const cipher = crypto.createCipheriv('aes-256-gcm', derived, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(keyAad({ type: 'passphrase', salt: salt.toString('base64') }));
      const wrapped = Buffer.concat([cipher.update(dataKey), cipher.final()]);
      return {
        type: 'passphrase',
        algorithm: 'scrypt+AES-256-GCM',
        protectedKey: wrapped.toString('base64'),
        salt: salt.toString('base64'),
        nonce: nonce.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        scrypt: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem, keyLength: DATA_KEY_BYTES },
      };
    } finally {
      derived.fill(0);
    }
  }
  throw new ArchiveError('未知密钥保护模式', 'INVALID_KEY_MODE');
}

function decodeBase64(value, label) {
  if (typeof value !== 'string' || !value) throw new ArchiveError(`${label} 无效`, 'INVALID_MANIFEST');
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0 || decoded.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) {
    throw new ArchiveError(`${label} 无效`, 'INVALID_MANIFEST');
  }
  return decoded;
}

function unwrapDataKey(keyWrap, passphrase) {
  if (!keyWrap || typeof keyWrap !== 'object' || Array.isArray(keyWrap)) {
    throw new ArchiveError('manifest 密钥包裹信息无效', 'INVALID_MANIFEST');
  }
  if (keyWrap.type === 'dpapi-current-user') {
    if (keyWrap.algorithm !== 'ProtectedData.CurrentUser') throw new ArchiveError('DPAPI 包裹参数无效', 'INVALID_MANIFEST');
    const dataKey = powershellDpapi('unprotect', decodeBase64(keyWrap.protectedKey, 'DPAPI 包裹密钥'));
    if (dataKey.length !== DATA_KEY_BYTES) throw new ArchiveError('DPAPI 解包的数据密钥长度无效', 'INVALID_KEY');
    return dataKey;
  }
  if (keyWrap.type === 'passphrase') {
    if (keyWrap.algorithm !== 'scrypt+AES-256-GCM') throw new ArchiveError('passphrase 包裹参数无效', 'INVALID_MANIFEST');
    const salt = decodeBase64(keyWrap.salt, 'scrypt salt');
    const nonce = decodeBase64(keyWrap.nonce, '包裹 nonce');
    const tag = decodeBase64(keyWrap.tag, '包裹 tag');
    const protectedKey = decodeBase64(keyWrap.protectedKey, '包裹密钥');
    const parameters = keyWrap.scrypt;
    if (salt.length !== SALT_BYTES || nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES || protectedKey.length !== DATA_KEY_BYTES) {
      throw new ArchiveError('passphrase 包裹参数长度无效', 'INVALID_MANIFEST');
    }
    if (!parameters || parameters.N !== SCRYPT.N || parameters.r !== SCRYPT.r || parameters.p !== SCRYPT.p || parameters.keyLength !== DATA_KEY_BYTES || parameters.maxmem !== SCRYPT.maxmem) {
      throw new ArchiveError('scrypt 参数不受支持', 'INVALID_MANIFEST');
    }
    const pass = Buffer.from(String(passphrase || ''), 'utf8');
    if (pass.length < 8) throw new ArchiveError('passphrase 至少需要 8 个 UTF-8 字节', 'INVALID_PASSPHRASE');
    const derived = crypto.scryptSync(pass, salt, DATA_KEY_BYTES, SCRYPT);
    pass.fill(0);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', derived, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(keyAad(keyWrap));
      decipher.setAuthTag(tag);
      const result = Buffer.concat([decipher.update(protectedKey), decipher.final()]);
      if (result.length !== DATA_KEY_BYTES) throw new ArchiveError('解包的数据密钥长度无效', 'INVALID_KEY');
      return result;
    } catch (error) {
      if (error instanceof ArchiveError) throw error;
      throw new ArchiveError('passphrase 错误或包裹密钥已损坏', 'KEY_UNWRAP_FAILED');
    } finally {
      derived.fill(0);
    }
  }
  throw new ArchiveError('manifest 使用了未知密钥保护模式', 'INVALID_MANIFEST');
}

function encryptBlob(dataKey, content, blobId) {
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', dataKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(`${BLOB_AAD_PREFIX}${blobId}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(content), cipher.final()]);
  return {
    ciphertext,
    record: { id: blobId, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), bytes: content.length },
  };
}

function decryptBlob(dataKey, ciphertext, record) {
  const nonce = decodeBase64(record.nonce, 'blob nonce');
  const tag = decodeBase64(record.tag, 'blob tag');
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new ArchiveError('blob 加密参数长度无效', 'INVALID_BLOB');
  const decipher = crypto.createDecipheriv('aes-256-gcm', dataKey, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(`${BLOB_AAD_PREFIX}${record.id}`, 'utf8'));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (_) {
    throw new ArchiveError('blob 密钥错误或密文已篡改', 'BLOB_AUTH_FAILED');
  }
}

function readManifest(archiveDirectory) {
  const manifestPath = path.join(archiveDirectory, 'manifest.json');
  let stat;
  try {
    stat = fs.statSync(manifestPath);
  } catch (_) {
    throw new ArchiveError('无法读取 archive manifest', 'MISSING_MANIFEST');
  }
  if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) throw new ArchiveError('archive manifest 无效', 'INVALID_MANIFEST');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (_) {
    throw new ArchiveError('archive manifest 不是有效 JSON', 'INVALID_MANIFEST');
  }
  if (!manifest || manifest.schema !== ARCHIVE_SCHEMA || manifest.version !== ARCHIVE_VERSION || manifest.cipher !== CIPHER || !Array.isArray(manifest.blobs) || !Array.isArray(manifest.files)) {
    throw new ArchiveError('archive manifest 格式不受支持', 'INVALID_MANIFEST');
  }
  return manifest;
}

function validateManifestEntries(manifest) {
  const blobIds = new Set();
  for (const blob of manifest.blobs) {
    if (!blob || !/^[a-f0-9]{64}$/.test(blob.id || '') || blobIds.has(blob.id)) throw new ArchiveError('manifest blob 索引无效', 'INVALID_MANIFEST');
    if (!Number.isSafeInteger(blob.bytes) || blob.bytes < 0) throw new ArchiveError('manifest blob 大小无效', 'INVALID_MANIFEST');
    blobIds.add(blob.id);
  }
  const files = [];
  for (const entry of manifest.files) {
    if (!entry || !blobIds.has(entry.blob) || !/^[a-f0-9]{64}$/.test(entry.contentHash || '')) throw new ArchiveError('manifest 文件索引无效', 'INVALID_MANIFEST');
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw new ArchiveError('manifest 文件大小无效', 'INVALID_MANIFEST');
    files.push({ ...entry, path: normalizeRelativePath(entry.path) });
  }
  return { blobIds, files };
}

function listArchiveFiles(archiveDirectory) {
  const found = [];
  const stack = [archiveDirectory];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new ArchiveError('archive 不得包含符号链接', 'INVALID_ARCHIVE');
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile()) found.push(toPosix(path.relative(archiveDirectory, absolute)));
      else throw new ArchiveError('archive 包含不支持的文件类型', 'INVALID_ARCHIVE');
    }
  }
  return found.sort();
}

function calculateArchiveHash(archiveDirectory) {
  const digest = crypto.createHash('sha256');
  for (const relativePath of listArchiveFiles(archiveDirectory)) {
    const content = fs.readFileSync(path.join(archiveDirectory, ...relativePath.split('/')));
    digest.update(relativePath, 'utf8');
    digest.update('\0');
    digest.update(String(content.length), 'utf8');
    digest.update('\0');
    digest.update(content);
  }
  return digest.digest('hex');
}

function assertNoExtraArchiveFiles(archiveDirectory, manifest, entries) {
  const expected = new Set(['manifest.json']);
  for (const blob of manifest.blobs) expected.add(`blobs/${blob.id}.bin`);
  const actual = listArchiveFiles(archiveDirectory);
  if (actual.length !== expected.size || actual.some((file) => !expected.has(file))) {
    throw new ArchiveError('archive 包含 manifest 未登记的文件', 'INVALID_ARCHIVE');
  }
  if (entries.files.length === 0) throw new ArchiveError('archive 没有可恢复文件', 'INVALID_MANIFEST');
}

function verifyArchive(archiveDirectory, { passphrase, expectedArchiveHash } = {}) {
  const absoluteDirectory = path.resolve(archiveDirectory);
  const manifest = readManifest(absoluteDirectory);
  const entries = validateManifestEntries(manifest);
  assertNoExtraArchiveFiles(absoluteDirectory, manifest, entries);
  const dataKey = unwrapDataKey(manifest.keyWrap, passphrase);
  try {
    const blobCache = new Map();
    for (const blob of manifest.blobs) {
      const ciphertext = fs.readFileSync(path.join(absoluteDirectory, 'blobs', `${blob.id}.bin`));
      const plaintext = decryptBlob(dataKey, ciphertext, blob);
      if (plaintext.length !== blob.bytes || sha256(plaintext) !== blob.id) throw new ArchiveError('blob 内容摘要不匹配', 'BLOB_HASH_MISMATCH');
      blobCache.set(blob.id, plaintext);
    }
    for (const entry of entries.files) {
      const plaintext = blobCache.get(entry.blob);
      if (plaintext.length !== entry.bytes || sha256(plaintext) !== entry.contentHash) throw new ArchiveError(`文件摘要不匹配: ${entry.path}`, 'FILE_HASH_MISMATCH');
    }
  } finally {
    dataKey.fill(0);
  }
  const archiveHash = calculateArchiveHash(absoluteDirectory);
  assertExpectedHash(archiveHash, expectedArchiveHash, 'archive hash');
  return { valid: true, archiveHash, blobCount: manifest.blobs.length, fileCount: entries.files.length };
}

function applyArchive({ root, sources, keyMode, passphrase, archiveDirectory, expectedPlanHash }) {
  if (!archiveDirectory) throw new ArchiveError('必须指定 archiveDirectory', 'INVALID_INPUT');
  const target = path.resolve(archiveDirectory);
  if (fs.existsSync(target)) throw new ArchiveError('目标 archive 已存在，拒绝覆盖', 'ARCHIVE_EXISTS');
  const plan = buildArchivePlan({ root, sources, keyMode });
  assertExpectedHash(plan.planHash, expectedPlanHash, 'plan hash');
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const staging = path.join(parent, `.tmp-${path.basename(target)}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const dataKey = crypto.randomBytes(DATA_KEY_BYTES);
  try {
    fs.mkdirSync(path.join(staging, 'blobs'), { recursive: true, mode: 0o700 });
    const blobs = new Map();
    const files = [];
    for (const source of plan.sources) {
      const { absolute } = resolveInside(root, source.path);
      assertRegularFile(absolute);
      const content = fs.readFileSync(absolute);
      if (content.length !== source.bytes || sha256(content) !== source.contentHash) {
        throw new ArchiveError(`计划生成后输入发生变化: ${source.path}`, 'PLAN_STALE');
      }
      const blobId = source.contentHash;
      if (!blobs.has(blobId)) {
        const encrypted = encryptBlob(dataKey, content, blobId);
        atomicWriteFile(path.join(staging, 'blobs', `${blobId}.bin`), encrypted.ciphertext);
        blobs.set(blobId, encrypted.record);
      }
      files.push({ path: source.path, blob: blobId, bytes: source.bytes, contentHash: source.contentHash });
    }
    const manifest = {
      schema: ARCHIVE_SCHEMA,
      version: ARCHIVE_VERSION,
      createdAt: new Date().toISOString(),
      cipher: CIPHER,
      keyWrap: wrapDataKey(dataKey, { keyMode, passphrase }),
      blobs: [...blobs.values()].sort((left, right) => left.id.localeCompare(right.id)),
      files: files.sort((left, right) => left.path.localeCompare(right.path)),
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    atomicWriteFile(path.join(staging, 'manifest.json'), manifestBytes);
    fs.renameSync(staging, target);
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) { /* best effort cleanup */ }
    throw error;
  } finally {
    dataKey.fill(0);
  }
  return { applied: true, planHash: plan.planHash, archiveHash: calculateArchiveHash(target), fileCount: plan.sources.length };
}

function restoreArchive(archiveDirectory, { outputDirectory, passphrase, expectedArchiveHash } = {}) {
  if (!outputDirectory) throw new ArchiveError('必须指定 outputDirectory', 'INVALID_INPUT');
  const target = path.resolve(outputDirectory);
  if (fs.existsSync(target)) throw new ArchiveError('恢复目标已存在，拒绝覆盖', 'OUTPUT_EXISTS');
  const verification = verifyArchive(archiveDirectory, { passphrase, expectedArchiveHash });
  const absoluteDirectory = path.resolve(archiveDirectory);
  const manifest = readManifest(absoluteDirectory);
  const entries = validateManifestEntries(manifest);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const staging = path.join(parent, `.tmp-${path.basename(target)}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const dataKey = unwrapDataKey(manifest.keyWrap, passphrase);
  try {
    fs.mkdirSync(staging, { recursive: false, mode: 0o700 });
    for (const entry of entries.files) {
      const record = manifest.blobs.find((blob) => blob.id === entry.blob);
      const ciphertext = fs.readFileSync(path.join(absoluteDirectory, 'blobs', `${record.id}.bin`));
      const plaintext = decryptBlob(dataKey, ciphertext, record);
      if (sha256(plaintext) !== entry.contentHash) throw new ArchiveError(`恢复内容摘要不匹配: ${entry.path}`, 'FILE_HASH_MISMATCH');
      atomicWriteFile(path.join(staging, ...entry.path.split('/')), plaintext);
    }
    fs.renameSync(staging, target);
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) { /* best effort cleanup */ }
    throw error;
  } finally {
    dataKey.fill(0);
  }
  return { restored: true, ...verification, outputDirectory: target };
}

module.exports = {
  ArchiveError,
  PLAN_SCHEMA,
  ARCHIVE_SCHEMA,
  ARCHIVE_VERSION,
  SCRYPT,
  buildArchivePlan,
  applyArchive,
  verifyArchive,
  restoreArchive,
  calculateArchiveHash,
  atomicWriteFile,
  wrapDataKey,
  unwrapDataKey,
};
