'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ADMIN_SESSION_COOKIE,
  DEFAULT_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_LOGIN_MAX_FAILURES,
  DEFAULT_LOGIN_WINDOW_MS,
  DEFAULT_MAX_SESSIONS,
  AdminSessionError,
  LoginRateLimitError,
  createAdminSessionManager,
  parseCookieHeader,
  parseAdminSessionCookie,
  serializeAdminSessionCookie,
  clearAdminSessionCookie,
  isSameOriginRequest,
  assertCsrfRequest,
  createCsrfToken,
  verifyCsrfToken,
  sanitizeNextPath,
  createLoginRateLimiter,
} = require('./lib/admin-session');

function decodeOpaque(value) {
  return Buffer.from(value, 'base64url');
}

test('session defaults match the security policy', () => {
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 60 * 60 * 1000);
  assert.equal(DEFAULT_ABSOLUTE_TIMEOUT_MS, 8 * 60 * 60 * 1000);
  assert.equal(DEFAULT_MAX_SESSIONS, 100);
  assert.equal(DEFAULT_LOGIN_WINDOW_MS, 15 * 60 * 1000);
  assert.equal(DEFAULT_LOGIN_MAX_FAILURES, 5);
});

test('create issues unique 32-byte opaque ids and bearer tokens', () => {
  const manager = createAdminSessionManager();
  try {
    const first = manager.create({ fingerprint: 'client-a' });
    const second = manager.create({ fingerprint: 'client-b' });

    assert.equal(decodeOpaque(first.id).length, 32);
    assert.equal(decodeOpaque(first.token).length, 32);
    assert.equal(decodeOpaque(second.id).length, 32);
    assert.equal(decodeOpaque(second.token).length, 32);
    assert.notEqual(first.id, second.id);
    assert.notEqual(first.token, second.token);
    assert.equal(first.cookieValue, `${first.id}.${first.token}`);
    assert.ok(manager.authenticate(first.id, first.token, 'client-a'));
  } finally {
    manager.close();
  }
});

test('authentication requires the exact token and bound fingerprint', () => {
  const manager = createAdminSessionManager();
  try {
    const session = manager.create({ fingerprint: 'network:192.0.2.10' });
    assert.equal(manager.authenticate(session.id, `${session.token}x`, 'network:192.0.2.10'), null);
    assert.equal(manager.authenticate(session.id, session.token, 'network:192.0.2.11'), null);
    assert.equal(manager.authenticate(session.id, session.token, 'network:192.0.2.10').id, session.id);
  } finally {
    manager.close();
  }
});

test('idle timeout slides forward on successful authentication', () => {
  let now = 1_000;
  const manager = createAdminSessionManager({ now: () => now, idleTimeoutMs: 100, absoluteTimeoutMs: 1_000 });
  try {
    const session = manager.create({ fingerprint: 'client' });
    now = 1_099;
    assert.ok(manager.authenticate(session.id, session.token, 'client'));
    now = 1_198;
    assert.ok(manager.authenticate(session.id, session.token, 'client'));
    now = 1_298;
    assert.equal(manager.authenticate(session.id, session.token, 'client'), null);
  } finally {
    manager.close();
  }
});

test('absolute timeout cannot be extended by activity', () => {
  let now = 0;
  const manager = createAdminSessionManager({ now: () => now, idleTimeoutMs: 100, absoluteTimeoutMs: 500 });
  try {
    const session = manager.create({ fingerprint: 'client' });
    for (now = 99; now < 500; now += 99) {
      assert.ok(manager.authenticate(session.id, session.token, 'client'));
    }
    now = 500;
    assert.equal(manager.authenticate(session.id, session.token, 'client'), null);
  } finally {
    manager.close();
  }
});

test('rotateToken invalidates the old token while preserving the session id', () => {
  const manager = createAdminSessionManager();
  try {
    const original = manager.create({ fingerprint: 'client' });
    const rotated = manager.rotateToken(original.id, original.token, 'client');
    assert.equal(rotated.id, original.id);
    assert.equal(rotated.cookieValue, `${original.id}.${rotated.token}`);
    assert.equal(manager.authenticate(original.id, original.token, 'client'), null);
    assert.ok(manager.authenticate(original.id, rotated.token, 'client'));
    assert.equal(manager.rotateToken(original.id, original.token, 'client'), null);
    assert.equal(manager.rotateToken(original.id, rotated.token, 'different-client'), null);
  } finally {
    manager.close();
  }
});

test('logout, revokeAll, capacity and close enforce lifecycle limits', () => {
  let now = 0;
  const manager = createAdminSessionManager({ now: () => now, maxSessions: 2 });
  const first = manager.create({ fingerprint: 'a' });
  const second = manager.create({ fingerprint: 'b' });
  now = 1;
  const third = manager.create({ fingerprint: 'c' });

  assert.equal(manager.health().sessions, 2);
  assert.equal(manager.authenticate(first.id, first.token, 'a'), null);
  assert.ok(manager.authenticate(second.id, second.token, 'b'));
  assert.ok(manager.authenticate(third.id, third.token, 'c'));
  assert.equal(manager.logout(second.id, second.token), true);
  assert.equal(manager.logout(second.id, second.token), false);
  assert.equal(manager.revokeAll(), 1);
  assert.equal(manager.health().sessions, 0);
  assert.equal(manager.close().status, 'closed');
  assert.throws(() => manager.create({ fingerprint: 'd' }), AdminSessionError);
});

test('admin cookie serialization is strict, scoped and HTTPS-only', () => {
  const value = `${'a'.repeat(43)}.${'b'.repeat(43)}`;
  const httpCookie = serializeAdminSessionCookie(value, { socket: { encrypted: false } });
  const httpsCookie = serializeAdminSessionCookie(value, { socket: { encrypted: true } });
  const forwardedProtoOnly = serializeAdminSessionCookie(value, {
    headers: { 'x-forwarded-proto': 'https' },
    socket: { encrypted: false },
  });

  assert.match(httpCookie, /^mg_admin_session=/);
  assert.match(httpCookie, /; Path=\/admin/);
  assert.match(httpCookie, /; HttpOnly/);
  assert.match(httpCookie, /; SameSite=Strict/);
  assert.doesNotMatch(httpCookie, /; Secure/);
  assert.doesNotMatch(forwardedProtoOnly, /; Secure/);
  assert.match(httpsCookie, /; Secure/);
  assert.match(httpsCookie, /; SameSite=Strict$/);
  assert.equal(ADMIN_SESSION_COOKIE, 'mg_admin_session');

  const clear = clearAdminSessionCookie({ socket: { encrypted: true } });
  assert.match(clear, /Max-Age=0/);
  assert.match(clear, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
  assert.match(clear, /; Secure/);
  assert.match(clear, /; SameSite=Strict$/);
});

test('cookie parsing handles quoting, duplicates and invalid session values', () => {
  const value = `${'a'.repeat(43)}.${'b'.repeat(43)}`;
  const cookies = parseCookieHeader(`theme=dark; encoded=${encodeURIComponent('a b')}; ${ADMIN_SESSION_COOKIE}="${value}"; ${ADMIN_SESSION_COOKIE}=attacker`);
  assert.equal(cookies.encoded, 'a b');
  assert.equal(cookies[ADMIN_SESSION_COOKIE], value);
  assert.deepEqual(parseAdminSessionCookie(`${ADMIN_SESSION_COOKIE}=${value}`), { id: 'a'.repeat(43), token: 'b'.repeat(43), value });
  assert.equal(parseAdminSessionCookie(`${ADMIN_SESSION_COOKIE}=too-short.bad`), null);
  assert.equal(parseAdminSessionCookie(''), null);
});

test('CSRF origin checks reject cross-origin unsafe requests', () => {
  const sameOrigin = {
    method: 'POST',
    headers: { host: 'gateway.example', origin: 'https://gateway.example' },
    socket: { encrypted: true },
  };
  const crossOrigin = { ...sameOrigin, headers: { ...sameOrigin.headers, origin: 'https://attacker.example' } };
  const safe = { method: 'GET', headers: { host: 'gateway.example' }, socket: { encrypted: true } };

  assert.equal(isSameOriginRequest(sameOrigin, 'https://gateway.example'), true);
  assert.equal(isSameOriginRequest(crossOrigin, 'https://gateway.example'), false);
  assert.equal(isSameOriginRequest(safe), true);
  assert.equal(assertCsrfRequest(sameOrigin, 'https://gateway.example'), true);
  assert.throws(() => assertCsrfRequest(crossOrigin, 'https://gateway.example'), { code: 'CSRF_ORIGIN_MISMATCH', statusCode: 403 });

  const token = createCsrfToken();
  assert.equal(verifyCsrfToken(token, token), true);
  assert.equal(verifyCsrfToken(token, `${token}x`), false);
});

test('next-path sanitizer accepts only the admin whitelist', () => {
  assert.equal(sanitizeNextPath('/admin'), '/admin');
  assert.equal(sanitizeNextPath('/admin/?view=logs#providers'), '/admin/?view=logs#providers');
  assert.equal(sanitizeNextPath('https://attacker.example/admin'), '/admin');
  assert.equal(sanitizeNextPath('//attacker.example/admin'), '/admin');
  assert.equal(sanitizeNextPath('/login'), '/admin');
});

test('login failures are limited to five attempts per rolling 15 minutes', () => {
  let now = 10_000;
  const limiter = createLoginRateLimiter({ now: () => now });
  try {
    for (let attempt = 1; attempt < 5; attempt += 1) {
      const status = limiter.recordFailure('192.0.2.50');
      assert.equal(status.blocked, false);
      assert.equal(status.attempts, attempt);
    }
    const blocked = limiter.recordFailure('192.0.2.50');
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.attempts, 5);
    assert.throws(() => limiter.assertAllowed('192.0.2.50'), LoginRateLimitError);
    assert.equal(limiter.check('192.0.2.51').blocked, false);

    now += DEFAULT_LOGIN_WINDOW_MS - 1;
    assert.equal(limiter.check('192.0.2.50').blocked, true);
    now += 1;
    assert.equal(limiter.check('192.0.2.50').blocked, false);
    limiter.reset('192.0.2.50');
    assert.equal(limiter.check('192.0.2.50').attempts, 0);
  } finally {
    limiter.close();
  }
});
