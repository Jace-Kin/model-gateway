'use strict';

// ============ 用户账户池 ============
// 与管理员 Token（cfg.gateway.adminToken）完全分离：管理员是"持有密钥的人"，
// 用户是"被授予账户的人"。两者鉴权路径、限流、页面入口都不同。
//
// 存储：config.json 的 users 段（与配置同生命周期、同原子写与受限 ACL 保护）。
// 口令：scrypt + 每账户独立随机盐，只存哈希，绝不存明文。
//
// 角色：
//   admin —— 与 Token 持有者同级，可管理渠道/密钥/其他用户
//   user  —— 只读看板与日志，不可改配置（remoteConsoleEnabled 决定其可见范围）

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
const MAX_USERS = 50;
const DEFAULT_MAX_FAILURES = 5;
const DEFAULT_LOCK_MINUTES = 15;

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, SCRYPT_OPTS).toString('hex');
  return { salt, hash: derived };
}

function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  let derived;
  try {
    derived = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, SCRYPT_OPTS).toString('hex');
  } catch (_) {
    return false;
  }
  const a = Buffer.from(derived, 'hex');
  const b = Buffer.from(String(expectedHash), 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createUserStore(options = {}) {
  const {
    getUsers = () => [],
    setUsers = () => {},
    now = () => Date.now(),
    maxFailures = DEFAULT_MAX_FAILURES,
    lockMinutes = DEFAULT_LOCK_MINUTES,
  } = options;

  // 阈值支持传函数：配置热重载后无需重启进程即可生效
  const resolveLimit = (value, fallback) => {
    const v = typeof value === 'function' ? value() : value;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const isValidUsername = (name) => typeof name === 'string' && USERNAME_RE.test(name);

  function list() {
    return getUsers().map(publicUser).filter(Boolean);
  }

  function publicUser(u) {
    if (!u || !u.username) return null;
    return {
      id: u.id,
      username: u.username,
      role: u.role === 'admin' ? 'admin' : 'user',
      enabled: u.enabled !== false,
      createdAt: u.createdAt || null,
      updatedAt: u.updatedAt || null,
      lastLoginAt: u.lastLoginAt || null,
      mustChangePassword: u.mustChangePassword === true,
    };
  }

  // 登录态描述（给日志/告警用，不含任何口令材料）
  function loginState(u, timestamp = now()) {
    if (!u) return { ok: false, reason: 'no-such-user' };
    if (u.enabled === false) return { ok: false, reason: 'disabled' };
    if (u.lockedUntil && u.lockedUntil > timestamp) {
      return { ok: false, reason: 'locked', retryAfterSeconds: Math.ceil((u.lockedUntil - timestamp) / 1000) };
    }
    return { ok: true };
  }

  function create(input = {}) {
    const username = String(input.username || '').trim();
    if (!isValidUsername(username)) {
      return { error: '用户名需为 3-32 位字母、数字、点、下划线或连字符' };
    }
    const password = String(input.password || '');
    if (password.length < 12) return { error: '密码至少 12 个字符' };
    if (password.length > 256) return { error: '密码过长（上限 256 字符）' };
    const users = getUsers();
    if (users.length >= MAX_USERS) return { error: `账户数量已达上限（${MAX_USERS}）` };
    if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      return { error: '用户名已存在' };
    }
    const { salt, hash } = hashPassword(password);
    const timestamp = now();
    const record = {
      id: `u-${crypto.randomBytes(8).toString('hex')}`,
      username,
      role: input.role === 'admin' ? 'admin' : 'user',
      salt,
      hash,
      enabled: input.enabled !== false,
      mustChangePassword: input.mustChangePassword === true,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastLoginAt: null,
      failCount: 0,
      lockedUntil: 0,
    };
    setUsers([...users, record]);
    return { user: publicUser(record) };
  }

  // 校验口令：成功清零失败计数，失败累加并在达阈值时锁定
  function verify(username, password) {
    const users = getUsers();
    const target = users.find((u) => u.username.toLowerCase() === String(username || '').toLowerCase());
    const state = loginState(target, now());
    if (!state.ok) return state;
    const limit = resolveLimit(maxFailures, DEFAULT_MAX_FAILURES);
    const lockLen = resolveLimit(lockMinutes, DEFAULT_LOCK_MINUTES);
    if (!verifyPassword(password, target.salt, target.hash)) {
      const next = { ...target };
      next.failCount = (target.failCount || 0) + 1;
      if (next.failCount >= limit) {
        next.lockedUntil = now() + lockLen * 60000;
        next.failCount = 0;
        setUsers(users.map((u) => (u === target ? next : u)));
        return { ok: false, reason: 'locked', retryAfterSeconds: lockLen * 60 };
      }
      setUsers(users.map((u) => (u === target ? next : u)));
      return { ok: false, reason: 'bad-credentials', remaining: limit - next.failCount };
    }
    const updated = { ...target, failCount: 0, lockedUntil: 0, lastLoginAt: now() };
    setUsers(users.map((u) => (u === target ? updated : u)));
    return { ok: true, user: publicUser(updated) };
  }

  function changePassword(id, newPassword, { requireCurrent = null } = {}) {
    const users = getUsers();
    const target = users.find((u) => u.id === id);
    if (!target) return { error: '账户不存在' };
    const password = String(newPassword || '');
    if (password.length < 12) return { error: '密码至少 12 个字符' };
    if (password.length > 256) return { error: '密码过长（上限 256 字符）' };
    if (requireCurrent != null && !verifyPassword(requireCurrent, target.salt, target.hash)) {
      return { error: '当前密码不正确' };
    }
    const { salt, hash } = hashPassword(password);
    const updated = {
      ...target, salt, hash,
      mustChangePassword: false,
      failCount: 0, lockedUntil: 0,
      updatedAt: now(),
    };
    setUsers(users.map((u) => (u === target ? updated : u)));
    return { user: publicUser(updated) };
  }

  function update(id, patch = {}) {
    const users = getUsers();
    const target = users.find((u) => u.id === id);
    if (!target) return { error: '账户不存在' };
    const updated = { ...target, updatedAt: now() };
    if (patch.role !== undefined) updated.role = patch.role === 'admin' ? 'admin' : 'user';
    if (patch.enabled !== undefined) updated.enabled = !!patch.enabled;
    if (patch.mustChangePassword !== undefined) updated.mustChangePassword = !!patch.mustChangePassword;
    if (patch.username !== undefined) {
      const username = String(patch.username).trim();
      if (!isValidUsername(username)) return { error: '用户名需为 3-32 位字母、数字、点、下划线或连字符' };
      if (users.some((u) => u.id !== id && u.username.toLowerCase() === username.toLowerCase())) {
        return { error: '用户名已存在' };
      }
      updated.username = username;
    }
    // 解锁并清零失败计数
    if (patch.unlock === true) { updated.lockedUntil = 0; updated.failCount = 0; }
    setUsers(users.map((u) => (u === target ? updated : u)));
    return { user: publicUser(updated) };
  }

  function remove(id) {
    const users = getUsers();
    const next = users.filter((u) => u.id !== id);
    if (next.length === users.length) return { error: '账户不存在' };
    setUsers(next);
    return { ok: true };
  }

  function getByUsername(username) {
    const target = getUsers().find((u) => u.username.toLowerCase() === String(username || '').toLowerCase());
    return target ? publicUser(target) : null;
  }

  return {
    list, create, verify, changePassword, update, remove,
    getByUsername, publicUser, loginState, isValidUsername,
    MAX_USERS, USERNAME_RE,
  };
}

module.exports = {
  createUserStore,
  hashPassword,
  verifyPassword,
  USERNAME_RE,
  MAX_USERS,
  DEFAULT_MAX_FAILURES,
  DEFAULT_LOCK_MINUTES,
};
