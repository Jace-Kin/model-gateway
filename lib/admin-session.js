'use strict';

const crypto = require('node:crypto');

const ADMIN_SESSION_COOKIE = 'mg_admin_session';
const ADMIN_SESSION_ID_BYTES = 32;
const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_LOGIN_MAX_FAILURES = 5;
const ADMIN_ALLOWED_NEXT_PATHS = Object.freeze(['/admin', '/admin/']);

class AdminSessionError extends Error {
  constructor(message, code = 'ADMIN_SESSION_ERROR', statusCode = 500) {
    super(message);
    this.name = 'AdminSessionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

class LoginRateLimitError extends Error {
  constructor(status) {
    super(`Too many login failures; retry in ${status.retryAfterSeconds} seconds`);
    this.name = 'LoginRateLimitError';
    this.code = 'LOGIN_RATE_LIMITED';
    this.statusCode = 429;
    this.retryAfterMs = status.retryAfterMs;
    this.retryAfterSeconds = status.retryAfterSeconds;
  }
}

function positiveInteger(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function normalizeFingerprint(fingerprint) {
  if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
    throw new TypeError('fingerprint must be a non-empty string');
  }
  const value = fingerprint.trim();
  if (value.length > 512) throw new TypeError('fingerprint is too long');
  return value;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest();
}

function hashHex(value) {
  return sha256(value).toString('hex');
}

function constantTimeHashEqual(left, right) {
  if (!Buffer.isBuffer(left) || !Buffer.isBuffer(right) || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function createOpaqueId(randomBytes = crypto.randomBytes) {
  return randomBytes(ADMIN_SESSION_ID_BYTES).toString('base64url');
}

function publicSession(session) {
  return Object.freeze({
    id: session.id,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    idleExpiresAt: session.idleExpiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
    // 主体信息：'admin' = Token 持有者，'user' = 账户池用户（带 userId/username/role）
    principal: session.principal || 'admin',
    userId: session.userId || null,
    username: session.username || null,
    role: session.role || 'admin',
  });
}

function normalizeCredentials(credentials, fallbackToken, fallbackFingerprint) {
  if (credentials && typeof credentials === 'object') {
    return {
      id: credentials.id || credentials.sessionId,
      token: credentials.token ?? fallbackToken,
      fingerprint: credentials.fingerprint ?? fallbackFingerprint,
    };
  }
  return { id: credentials, token: fallbackToken, fingerprint: fallbackFingerprint };
}

function createAdminSessionManager(options = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('options must be an object');

  const idleTimeoutMs = positiveInteger(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS, 'idleTimeoutMs');
  const absoluteTimeoutMs = positiveInteger(options.absoluteTimeoutMs, DEFAULT_ABSOLUTE_TIMEOUT_MS, 'absoluteTimeoutMs');
  const maxSessions = positiveInteger(options.maxSessions, DEFAULT_MAX_SESSIONS, 'maxSessions');

  const now = typeof options.now === 'function' ? options.now : Date.now;
  const randomBytes = typeof options.randomBytes === 'function' ? options.randomBytes : crypto.randomBytes;
  const sessions = new Map();
  let closed = false;

  function sessionHash(id) {
    return hashHex(id);
  }

  function pruneExpired(timestamp = now()) {
    for (const [idHash, session] of sessions) {
      if (timestamp >= session.absoluteExpiresAt || timestamp >= session.idleExpiresAt) {
        sessions.delete(idHash);
      }
    }
  }

  function enforceCapacity() {
    if (sessions.size < maxSessions) return;
    let oldestId = null;
    let oldestSession = null;
    for (const [idHash, session] of sessions) {
      if (!oldestSession
        || session.lastUsedAt < oldestSession.lastUsedAt
        || (session.lastUsedAt === oldestSession.lastUsedAt && session.createdAt < oldestSession.createdAt)) {
        oldestId = idHash;
        oldestSession = session;
      }
    }
    if (oldestId !== null) sessions.delete(oldestId);
  }

  function findActive(id, timestamp = now()) {
    if (typeof id !== 'string' || !id) return null;
    const idHash = sessionHash(id);
    const session = sessions.get(idHash);
    if (!session) return null;
    if (timestamp >= session.absoluteExpiresAt || timestamp >= session.idleExpiresAt) {
      sessions.delete(idHash);
      return null;
    }
    return session;
  }

  function verifyToken(session, token) {
    if (typeof token !== 'string' || !token || token.length > 256) return false;
    return constantTimeHashEqual(session.tokenFingerprint, sha256(token));
  }

  function create(input = {}) {
    if (closed) throw new AdminSessionError('Session manager is closed', 'SESSION_MANAGER_CLOSED', 503);
    const timestamp = now();
    pruneExpired(timestamp);
    enforceCapacity();

    const fingerprint = normalizeFingerprint(typeof input === 'string' ? input : input.fingerprint);
    const id = createOpaqueId(randomBytes);
    const token = createOpaqueId(randomBytes);
    if (id === token) throw new AdminSessionError('Session credential collision', 'SESSION_CREDENTIAL_COLLISION', 500);

    const session = {
      id,
      fingerprint,
      tokenFingerprint: sha256(token),
      createdAt: timestamp,
      lastUsedAt: timestamp,
      idleExpiresAt: timestamp + idleTimeoutMs,
      absoluteExpiresAt: timestamp + absoluteTimeoutMs,
      // 主体：管理员 Token 会话默认 admin；用户会话显式携带用户身份与角色
      principal: (input && input.principal) || 'admin',
      userId: (input && input.userId) || null,
      username: (input && input.username) || null,
      role: (input && input.role) || 'admin',
    };
    sessions.set(sessionHash(id), session);
    return Object.freeze({ ...publicSession(session), token, cookieValue: `${id}.${token}` });
  }

  // 仅撤销某用户的会话（改密/禁用时用），不动管理员会话
  function revokeByUserId(userId) {
    let count = 0;
    for (const [key, session] of sessions) {
      if (session.userId && session.userId === userId) { sessions.delete(key); count += 1; }
    }
    return count;
  }

  // 列出某用户的活跃会话 id（用于在撤销前记录"为什么掉线"）
  function listByUserId(userId) {
    const out = [];
    for (const session of sessions.values()) {
      if (session.userId && session.userId === userId) out.push({ id: session.id });
    }
    return out;
  }

  function authenticate(input, token, fingerprint) {
    if (closed) return null;
    const timestamp = now();
    const credentials = normalizeCredentials(input, token, fingerprint);
    const session = findActive(credentials.id, timestamp);
    if (!session || !verifyToken(session, credentials.token)) return null;

    const suppliedFingerprint = credentials.fingerprint;
    if (suppliedFingerprint !== undefined) {
      let normalized;
      try {
        normalized = normalizeFingerprint(suppliedFingerprint);
      } catch (_) {
        return null;
      }
      if (!constantTimeHashEqual(sha256(session.fingerprint), sha256(normalized))) return null;
    }

    session.lastUsedAt = timestamp;
    session.idleExpiresAt = timestamp + idleTimeoutMs;
    return publicSession(session);
  }

  function logout(input, token, fingerprint) {
    const credentials = normalizeCredentials(input, token, fingerprint);
    const session = findActive(credentials.id);
    if (!session || !verifyToken(session, credentials.token)) return false;
    if (credentials.fingerprint !== undefined) {
      let normalized;
      try {
        normalized = normalizeFingerprint(credentials.fingerprint);
      } catch (_) {
        return false;
      }
      if (!constantTimeHashEqual(sha256(session.fingerprint), sha256(normalized))) return false;
    }
    return sessions.delete(sessionHash(credentials.id));
  }

  function rotateToken(input, currentToken, fingerprint) {
    if (closed) throw new AdminSessionError('Session manager is closed', 'SESSION_MANAGER_CLOSED', 503);
    const timestamp = now();
    const credentials = normalizeCredentials(input, currentToken, fingerprint);
    const session = findActive(credentials.id, timestamp);
    if (!session || !verifyToken(session, credentials.token)) return null;

    if (credentials.fingerprint !== undefined) {
      let normalized;
      try {
        normalized = normalizeFingerprint(credentials.fingerprint);
      } catch (_) {
        return null;
      }
      if (!constantTimeHashEqual(sha256(session.fingerprint), sha256(normalized))) return null;
    }

    const token = createOpaqueId(randomBytes);
    if (session.id === token) throw new AdminSessionError('Session credential collision', 'SESSION_CREDENTIAL_COLLISION', 500);
    session.tokenFingerprint = sha256(token);
    session.lastUsedAt = timestamp;
    session.idleExpiresAt = timestamp + idleTimeoutMs;
    return Object.freeze({
      ...publicSession(session),
      token,
      cookieValue: `${session.id}.${token}`,
      rotatedAt: timestamp,
    });
  }

  function revokeAll() {
    const count = sessions.size;
    sessions.clear();
    return count;
  }

  function health() {
    if (!closed) pruneExpired();
    return Object.freeze({
      status: closed ? 'closed' : sessions.size >= maxSessions ? 'capacity' : 'ok',
      closed,
      sessions: sessions.size,
      maxSessions,
      idleTimeoutMs,
      absoluteTimeoutMs,
    });
  }

  const cleanupIntervalMs = positiveInteger(options.cleanupIntervalMs, 60 * 1000, 'cleanupIntervalMs');
  const cleanupTimer = setInterval(pruneExpired, cleanupIntervalMs);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  function close() {
    if (!closed) {
      closed = true;
      clearInterval(cleanupTimer);
    }
    return health();
  }

  return Object.freeze({
    create,
    authenticate,
    logout,
    rotateToken,
    revokeAll,
    revokeByUserId,
    listByUserId,
    health,
    close,
  });
}

function parseCookieHeader(header) {
  if (typeof header !== 'string' || !header) return Object.create(null);
  const cookies = Object.create(null);
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    if (!name || Object.prototype.hasOwnProperty.call(cookies, name)) continue;
    let value = part.slice(separator + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try {
      cookies[name] = decodeURIComponent(value);
    } catch (_) {
      cookies[name] = value;
    }
  }
  return cookies;
}

function serializeCookie(name, value, options = {}) {
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) throw new TypeError('Invalid cookie name');
  const rawValue = String(value);
  if (/[\u0000-\u001f\u007f;]/.test(rawValue)) throw new TypeError('Invalid cookie value');
  const pairs = [`${name}=${encodeURIComponent(rawValue)}`];
  if (options.maxAge !== undefined) {
    if (!Number.isSafeInteger(options.maxAge)) throw new TypeError('maxAge must be a safe integer');
    pairs.push(`Max-Age=${options.maxAge}`);
  }
  if (options.domain) pairs.push(`Domain=${options.domain}`);
  pairs.push(`Path=${options.path || '/'}`);
  if (options.expires) pairs.push(`Expires=${options.expires}`);
  if (options.httpOnly) pairs.push('HttpOnly');
  if (options.secure) pairs.push('Secure');
  if (options.sameSite) pairs.push(`SameSite=${options.sameSite}`);
  return pairs.join('; ');
}

function isHttpsRequest(req) {
  return !!(req && req.socket && req.socket.encrypted);
}

function serializeAdminSessionCookie(value, options = {}) {
  let secure = false;
  if (typeof options === 'boolean') {
    secure = options;
  } else if (options && options.socket) {
    secure = isHttpsRequest(options);
  } else {
    secure = !!(options && options.secure === true);
  }
  return serializeCookie(ADMIN_SESSION_COOKIE, value, {
    path: '/admin',
    httpOnly: true,
    sameSite: 'Strict',
    secure,
  });
}

function clearAdminSessionCookie(options = {}) {
  let secure = false;
  if (typeof options === 'boolean') {
    secure = options;
  } else if (options && options.socket) {
    secure = isHttpsRequest(options);
  } else {
    secure = !!(options && options.secure === true);
  }
  return serializeCookie(ADMIN_SESSION_COOKIE, '', {
    path: '/admin',
    httpOnly: true,
    sameSite: 'Strict',
    secure,
    maxAge: 0,
    expires: 'Thu, 01 Jan 1970 00:00:00 GMT',
  });
}

function parseAdminSessionCookie(header, name = ADMIN_SESSION_COOKIE) {
  const value = parseCookieHeader(header)[name];
  if (typeof value !== 'string') return null;
  const separator = value.indexOf('.');
  if (separator <= 0 || separator === value.length - 1 || value.indexOf('.', separator + 1) !== -1) return null;
  const id = value.slice(0, separator);
  const token = value.slice(separator + 1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return Object.freeze({ id, token, value });
}

function normalizeOrigin(value) {
  if (typeof value !== 'string' || !value || value === 'null') return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    return url.origin;
  } catch (_) {
    return null;
  }
}

function getRequestOrigin(req) {
  if (!req || !req.headers) return null;
  const host = req.headers.host;
  if (typeof host !== 'string' || !host) return null;
  const protocol = isHttpsRequest(req) ? 'https:' : 'http:';
  return normalizeOrigin(`${protocol}//${host}`);
}

function isSameOriginRequest(req, expectedOrigin) {
  const method = String(req && req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const requestOrigin = normalizeOrigin(req && req.headers && req.headers.origin);
  const expected = normalizeOrigin(typeof expectedOrigin === 'function' ? expectedOrigin(req) : expectedOrigin || getRequestOrigin(req));
  return requestOrigin !== null && expected !== null && requestOrigin === expected;
}

function assertCsrfRequest(req, expectedOrigin) {
  if (!isSameOriginRequest(req, expectedOrigin)) {
    throw new AdminSessionError('Origin validation failed', 'CSRF_ORIGIN_MISMATCH', 403);
  }
  return true;
}

function createCsrfToken(randomBytes = crypto.randomBytes) {
  return randomBytes(32).toString('base64url');
}

function verifyCsrfToken(expectedToken, suppliedToken) {
  if (typeof expectedToken !== 'string' || typeof suppliedToken !== 'string') return false;
  const expected = Buffer.from(expectedToken);
  const supplied = Buffer.from(suppliedToken);
  return expected.length > 0 && expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}

function sanitizeNextPath(value, allowedPaths = ADMIN_ALLOWED_NEXT_PATHS) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/admin';
  let parsed;
  try {
    parsed = new URL(value, 'https://admin.invalid');
  } catch (_) {
    return '/admin';
  }
  if (parsed.origin !== 'https://admin.invalid') return '/admin';
  if (!Array.isArray(allowedPaths) || !allowedPaths.includes(parsed.pathname)) return '/admin';
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function createLoginRateLimiter(options = {}) {
  const windowMs = positiveInteger(options.windowMs, DEFAULT_LOGIN_WINDOW_MS, 'windowMs');
  const maxFailures = positiveInteger(options.maxFailures, DEFAULT_LOGIN_MAX_FAILURES, 'maxFailures');
  const maxKeys = positiveInteger(options.maxKeys, 10_000, 'maxKeys');
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const failures = new Map();
  let closed = false;

  function keyFor(identifier) {
    if (typeof identifier !== 'string' || !identifier.trim()) throw new TypeError('identifier must be a non-empty string');
    if (identifier.length > 512) throw new TypeError('identifier is too long');
    return identifier.trim();
  }

  function prune(timestamp) {
    const cutoff = timestamp - windowMs;
    for (const [key, attempts] of failures) {
      const active = attempts.filter((attempt) => attempt > cutoff);
      if (active.length) failures.set(key, active);
      else failures.delete(key);
    }
  }

  function enforceCapacity() {
    if (failures.size < maxKeys) return;
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, attempts] of failures) {
      const oldest = attempts[0];
      if (oldest < oldestAt) {
        oldestKey = key;
        oldestAt = oldest;
      }
    }
    if (oldestKey !== null) failures.delete(oldestKey);
  }

  function statusFor(identifier, timestamp = now()) {
    if (closed) throw new AdminSessionError('Login rate limiter is closed', 'RATE_LIMITER_CLOSED', 503);
    const key = keyFor(identifier);
    prune(timestamp);
    const attempts = (failures.get(key) || []).filter((attempt) => attempt > timestamp - windowMs);
    if (!attempts.length) {
      failures.delete(key);
      return { blocked: false, attempts: 0, remaining: maxFailures, retryAfterMs: 0, retryAfterSeconds: 0, retryAt: null };
    }
    const blocked = attempts.length >= maxFailures;
    const retryAfterMs = blocked ? Math.max(1, attempts[0] + windowMs - timestamp) : 0;
    return {
      blocked,
      attempts: attempts.length,
      remaining: Math.max(0, maxFailures - attempts.length),
      retryAfterMs,
      retryAfterSeconds: retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 0,
      retryAt: blocked ? attempts[0] + windowMs : null,
    };
  }

  function check(identifier, timestamp) {
    return statusFor(identifier, timestamp);
  }

  function recordFailure(identifier, timestamp = now()) {
    const key = keyFor(identifier);
    const status = statusFor(key, timestamp);
    const attempts = failures.get(key) || [];
    attempts.push(timestamp);
    failures.set(key, attempts);
    enforceCapacity();
    return statusFor(key, timestamp);
  }

  function reset(identifier) {
    if (closed) throw new AdminSessionError('Login rate limiter is closed', 'RATE_LIMITER_CLOSED', 503);
    failures.delete(keyFor(identifier));
  }

  function assertAllowed(identifier) {
    const status = statusFor(identifier);
    if (status.blocked) throw new LoginRateLimitError(status);
    return status;
  }

  function health() {
    return Object.freeze({ status: closed ? 'closed' : 'ok', closed, keys: failures.size, maxKeys, windowMs, maxFailures });
  }

  const cleanupIntervalMs = positiveInteger(options.cleanupIntervalMs, 60 * 1000, 'cleanupIntervalMs');
  const cleanupTimer = setInterval(() => prune(now()), cleanupIntervalMs);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  function close() {
    if (!closed) {
      closed = true;
      clearInterval(cleanupTimer);
    }
    return health();
  }

  return Object.freeze({
    check,
    recordFailure,
    reset,
    assertAllowed,
    health,
    close,
  });
}

module.exports = {
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_ID_BYTES,
  ADMIN_ALLOWED_NEXT_PATHS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_LOGIN_WINDOW_MS,
  DEFAULT_LOGIN_MAX_FAILURES,
  AdminSessionError,
  LoginRateLimitError,
  createAdminSessionManager,
  parseCookieHeader,
  parseCookies: parseCookieHeader,
  serializeCookie,
  serializeAdminSessionCookie,
  serializeSessionCookie: serializeAdminSessionCookie,
  clearAdminSessionCookie,
  clearSessionCookie: clearAdminSessionCookie,
  parseAdminSessionCookie,
  isHttpsRequest,
  getRequestOrigin,
  isSameOriginRequest,
  assertCsrfRequest,
  verifyCsrfRequest: assertCsrfRequest,
  createCsrfToken,
  verifyCsrfToken,
  sanitizeNextPath,
  createLoginRateLimiter,
};
