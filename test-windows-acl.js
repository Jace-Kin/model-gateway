'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { atomicWriteJson, restrictWindowsAcl, getSecureTmpDir } = require('./lib/atomic-file');

// 专门覆盖 Windows 受限 ACL 的测试，允许在本文件内调用系统命令读取/设置权限。
// 其余测试文件一律不得出现 child_process 调用（由 test-engineering-gates.js 把关）。

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-acl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readAcl(aclPath) {
  // 不依赖 Microsoft.PowerShell.Security 模块：GitHub Actions 等环境会把 PSModulePath
  // 指向 PowerShell 7，Windows PowerShell 5.1 自动加载同名模块时会失败，Get-Acl 不可用。
  // 这里直接用 .NET 的 ACL API，并用纯字符串输出，避免 ConvertTo-Json 等模块命令。
  const script = [
    '$p=$env:MG_TEST_ACL_PATH',
    'if([System.IO.Directory]::Exists($p)){$acl=[System.IO.Directory]::GetAccessControl($p)}else{$acl=[System.IO.File]::GetAccessControl($p)}',
    '$out=@()',
    'foreach($r in $acl.Access){$out+=($r.IdentityReference.Value+"|"+$r.AccessControlType)}',
    '[Console]::Out.Write($out -join "`n")',
  ].join(';');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 10000, env: { ...process.env, MG_TEST_ACL_PATH: aclPath },
  });
  return String(output || '').split(/\r?\n/).filter(Boolean).map((line) => {
    const [Identity, Type] = line.split('|');
    return { Identity, Type };
  });
}

function assertRestricted(aclPath) {
  const rules = readAcl(aclPath);
  assert.equal(rules.length, 3, `expected 3 restricted rules on ${aclPath}`);
  assert.equal(rules.some((r) => /Everyone|BUILTIN\\Users$/i.test(r.Identity)), false);
  assert.equal(rules.some((r) => /NT AUTHORITY\\SYSTEM/i.test(r.Identity)), true);
  assert.equal(rules.some((r) => /BUILTIN\\Administrators/i.test(r.Identity)), true);
}

test('sensitive atomic replacement keeps a restricted explicit ACL and reuses a secured temp dir', { skip: process.platform !== 'win32' }, (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'config.json');

  atomicWriteJson(target, { generation: 1 }, { windowsAcl: true });
  assertRestricted(target);
  // 受限临时目录一次性收紧，后续写入靠继承而不再逐文件调用 icacls
  const secureDir = getSecureTmpDir(target);
  assert.equal(secureDir, path.join(dir, '.secure-tmp'));
  assertRestricted(secureDir);

  atomicWriteJson(target, { generation: 2 }, { windowsAcl: true });
  assertRestricted(target);
});

test('restrictWindowsAcl tightens a directory once and files inherit it', { skip: process.platform !== 'win32' }, (t) => {
  const dir = tempDir(t);
  restrictWindowsAcl(dir, true);
  assertRestricted(dir);
  const child = path.join(dir, 'child.json');
  atomicWriteJson(child, { ok: true }, { windowsAcl: true });
  assertRestricted(child);
});
