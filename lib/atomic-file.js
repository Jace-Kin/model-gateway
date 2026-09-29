'use strict';

// Atomic file helpers. A write is durable only after the temporary file has
// been flushed and atomically renamed into place.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function assertFilePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new TypeError('filePath 必须是非空字符串');
  }
  return path.resolve(filePath);
}

function describeError(error, filePath, operation) {
  const detail = error && error.message ? error.message : String(error);
  const code = error && error.code ? ` (${error.code})` : '';
  const wrapped = new Error(`${operation} ${filePath} 失败${code}: ${detail}`);
  if (error && error.code) wrapped.code = error.code;
  if (error && error.syscall) wrapped.syscall = error.syscall;
  if (error && error.cause) wrapped.cause = error.cause;
  wrapped.path = filePath;
  wrapped.operation = operation;
  return wrapped;
}

function ensureParent(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

let currentUserSid = null;
function getCurrentUserSid() {
  if (currentUserSid) return currentUserSid;
  // MSYS2/Git Bash 会把 whoami.exe 解析成 Unix 版（不认 /user 参数），
  // 因此优先用 PowerShell 的 WindowsIdentity，whoami 作为回退。
  let sid = null;
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    ], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const m = String(out || '').match(/S-\d+(?:-\d+)+/);
    if (m) sid = m[0];
  } catch (_) { /* 回退到 whoami */ }
  if (!sid) {
    const output = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8', windowsHide: true, timeout: 10000,
    });
    const match = String(output || '').match(/S-\d+(?:-\d+)+/);
    if (!match) throw new Error('无法解析当前 Windows 用户 SID');
    sid = match[0];
  }
  currentUserSid = sid;
  return currentUserSid;
}

function runIcacls(args) {
  try {
    execFileSync('icacls.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message || '').trim();
    throw new Error(`icacls 失败${error.status == null ? '' : `(${error.status})`}: ${detail}`);
  }
}

function restrictWindowsAcl(target, isDir = false) {
  if (process.platform !== 'win32') return;
  const sid = getCurrentUserSid();
  // 目录用 (OI)(CI) 让新建子文件自动继承受限权限，从而免去每次写入都调用 icacls。
  const flag = isDir ? '(OI)(CI)(F)' : '(F)';
  runIcacls([
    target,
    '/inheritance:r',
    '/grant:r',
    `*${sid}:${flag}`,
    `*S-1-5-18:${flag}`,
    `*S-1-5-32-544:${flag}`,
  ]);
}

function restrictWindowsFileAcl(filePath) {
  return restrictWindowsAcl(filePath, false);
}

// 受限临时目录：与目标同卷，目录 ACL 一次性收紧，临时文件天然继承。
const secureTmpDirs = new Map();
function getSecureTmpDir(targetPath) {
  if (process.platform !== 'win32') return null;
  const dir = path.join(path.dirname(targetPath), '.secure-tmp');
  if (!secureTmpDirs.has(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    restrictWindowsAcl(dir, true);
    secureTmpDirs.set(dir, true);
  }
  return dir;
}
function assertSecureTmpDir(dir) {
  if (!dir) return;
  restrictWindowsAcl(dir, true);
}

function atomicWriteFile(filePath, data, options = {}) {
  const resolvedPath = assertFilePath(filePath);
  if (typeof options === 'string') options = { encoding: options };
  if (!options || typeof options !== 'object') options = {};
  const encoding = options.encoding || 'utf8';
  const mode = options.mode == null ? 0o600 : options.mode;
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), encoding);
  const wantsAcl = options.windowsAcl === true;
  const tmpDir = wantsAcl ? getSecureTmpDir(resolvedPath) : null;
  const tempDir = tmpDir || path.dirname(resolvedPath);
  const tempPath = path.join(
    tempDir,
    `.${path.basename(resolvedPath)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
  );
  let fd = null;
  try {
    ensureParent(resolvedPath);
    if (tmpDir) ensureParent(tempPath);
    fd = fs.openSync(tempPath, 'wx', mode);
    let written = 0;
    while (written < payload.length) written += fs.writeSync(fd, payload, written, payload.length - written);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    // 临时文件已从受限目录继承 ACL；仅在退回同目录且未继承时手工收紧。
    if (wantsAcl && !tmpDir) restrictWindowsFileAcl(tempPath);
    fs.renameSync(tempPath, resolvedPath);
    return resolvedPath;
  } catch (error) {
    if (fd != null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw describeError(error, resolvedPath, '原子写入');
  }
}

function atomicWriteJson(filePath, value, options = {}) {
  const pretty = options.pretty !== false;
  const text = JSON.stringify(value, null, pretty ? 2 : 0) + (options.trailingNewline === false ? '' : '\n');
  return atomicWriteFile(filePath, text, options);
}

function sha256File(filePath) {
  const resolvedPath = assertFilePath(filePath);
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(resolvedPath)).digest('hex');
  } catch (error) {
    throw describeError(error, resolvedPath, '计算 SHA-256');
  }
}

module.exports = {
  atomicWriteFile,
  atomicWriteJson,
  restrictWindowsFileAcl,
  restrictWindowsAcl,
  getSecureTmpDir,
  assertSecureTmpDir,
  sha256File,
};
