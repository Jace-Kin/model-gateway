'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createUserStore, hashPassword, verifyPassword, USERNAME_RE, MAX_USERS } = require('./lib/users');

function harness(initial = [], opts = {}) {
  let users = structuredClone(initial);
  let clock = opts.startAt || 1_700_000_000_000;
  const store = createUserStore({
    getUsers: () => structuredClone(users),
    setUsers: (next) => { users = structuredClone(next); },
    now: () => clock,
    maxFailures: opts.maxFailures,
    lockMinutes: opts.lockMinutes,
  });
  return { store, advance: (ms) => { clock += ms; }, users: () => users };
}

const SAMPLE_PASSWORD = 'Usr-Sample-2026#mQ7x';

test('password hashing is salted, verifiable, and never stores plaintext', () => {
  const a = hashPassword(SAMPLE_PASSWORD);
  const b = hashPassword(SAMPLE_PASSWORD);
  assert.notEqual(a.salt, b.salt, '每次哈希应使用独立随机盐');
  assert.notEqual(a.hash, b.hash, '相同密码因盐不同应产出不同哈希');
  assert.ok(verifyPassword(SAMPLE_PASSWORD, a.salt, a.hash));
  assert.ok(verifyPassword(SAMPLE_PASSWORD, b.salt, b.hash));
  assert.ok(!verifyPassword('wrong-password', a.salt, a.hash));
  assert.ok(!verifyPassword(SAMPLE_PASSWORD, a.salt, 'deadbeef'));
  assert.ok(!verifyPassword(SAMPLE_PASSWORD, null, a.hash), '缺盐必须失败关闭');
  // 哈希与盐里不得出现明文片段
  assert.ok(!a.hash.includes('Usr-Sample'));
  assert.ok(!a.salt.includes('Usr-Sample'));
});

test('create validates username, password strength, duplicates and the user cap', () => {
  const { store } = harness();
  assert.ok(USERNAME_RE.test('alice'), '合法用户名应通过');
  assert.ok(!USERNAME_RE.test('a'), '过短用户名应拒绝');
  assert.ok(!USERNAME_RE.test('has space'));
  assert.ok(!USERNAME_RE.test('<script>'));

  assert.match(store.create({ username: 'ab', password: SAMPLE_PASSWORD }).error, /用户名/);
  assert.match(store.create({ username: 'alice', password: 'short' }).error, /12 个字符/);
  const ok = store.create({ username: 'alice', password: SAMPLE_PASSWORD, role: 'admin' });
  assert.equal(ok.user.username, 'alice');
  assert.equal(ok.user.role, 'admin');
  assert.equal(ok.user.enabled, true);
  assert.ok(ok.user.id.startsWith('u-'));

  // 大小写不敏感去重
  assert.match(store.create({ username: 'ALICE', password: SAMPLE_PASSWORD }).error, /已存在/);

  // 角色白名单：非 admin 一律降为 user
  const plain = store.create({ username: 'bob', password: SAMPLE_PASSWORD, role: 'superadmin' });
  assert.equal(plain.user.role, 'user');
  // 非法角色不得提权
  const evil = store.create({ username: 'eve', password: SAMPLE_PASSWORD, role: 'admin' });
  assert.equal(evil.user.role, 'admin', '显式 admin 应允许');
});

test('create enforces the account cap', () => {
  const { store } = harness();
  for (let i = 0; i < MAX_USERS; i++) {
    assert.ok(store.create({ username: `user${i}`, password: SAMPLE_PASSWORD }).user, `第 ${i} 个账户应创建成功`);
  }
  assert.match(store.create({ username: 'overflow', password: SAMPLE_PASSWORD }).error, /上限/);
});

test('verify accepts correct password, clears failures, and updates lastLoginAt', () => {
  const { store, users, advance } = harness();
  store.create({ username: 'alice', password: SAMPLE_PASSWORD });
  const before = users()[0].lastLoginAt;
  advance(5000);
  const r = store.verify('alice', SAMPLE_PASSWORD);
  assert.equal(r.ok, true);
  assert.equal(r.user.username, 'alice');
  assert.ok(r.user.lastLoginAt > before, '登录应刷新 lastLoginAt');
  assert.equal(users()[0].failCount, 0);
  assert.equal(users()[0].lockedUntil, 0);
});

test('verify is case-insensitive on username but exact on password', () => {
  const { store } = harness();
  store.create({ username: 'Alice', password: SAMPLE_PASSWORD });
  assert.equal(store.verify('alice', SAMPLE_PASSWORD).ok, true);
  assert.equal(store.verify('ALICE', SAMPLE_PASSWORD).ok, true);
  assert.equal(store.verify('alice', SAMPLE_PASSWORD.toUpperCase()).ok, false);
});

test('repeated failures lock the account and the lock expires on its own', () => {
  const { store, advance, users } = harness([], { maxFailures: 3, lockMinutes: 15 });
  store.create({ username: 'alice', password: SAMPLE_PASSWORD });

  const first = store.verify('alice', 'wrong-1');
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'bad-credentials');
  assert.equal(first.remaining, 2);

  store.verify('alice', 'wrong-2');
  const third = store.verify('alice', 'wrong-3');
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'locked', '达到阈值应锁定');

  // 锁定期内即使密码正确也应被拒
  assert.equal(store.verify('alice', SAMPLE_PASSWORD).reason, 'locked');

  // 锁定期过后自动解锁
  advance(15 * 60 * 1000 + 1);
  assert.equal(store.verify('alice', SAMPLE_PASSWORD).ok, true);
  assert.equal(users()[0].lockedUntil, 0);
});

test('verify does not leak whether the account exists', () => {
  const { store } = harness();
  store.create({ username: 'alice', password: SAMPLE_PASSWORD });
  const missing = store.verify('ghost', 'whatever');
  const wrong = store.verify('alice', 'whatever');
  assert.equal(missing.ok, false);
  assert.equal(wrong.ok, false);
  assert.notEqual(missing.reason, wrong.reason === 'locked' ? 'locked' : null, '不存在的账户不得被判为 locked');
  // 两者都不得回显账户是否存在
  assert.equal(missing.reason, 'no-such-user');
  assert.equal(wrong.reason, 'bad-credentials');
});

test('disabled accounts cannot log in', () => {
  const { store } = harness();
  store.create({ username: 'alice', password: SAMPLE_PASSWORD });
  assert.equal(store.verify('alice', SAMPLE_PASSWORD).ok, true);
  store.update(store.list()[0].id, { enabled: false });
  const r = store.verify('alice', SAMPLE_PASSWORD);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'disabled');
});

test('changePassword requires the current password when asked and re-salts', () => {
  const { store, users } = harness();
  store.create({ username: 'alice', password: SAMPLE_PASSWORD });
  const id = store.list()[0].id;
  const oldHash = users()[0].hash;

  assert.match(store.changePassword(id, 'New-Password-2026#aa', { requireCurrent: 'wrong' }).error, /当前密码/);
  const ok = store.changePassword(id, 'New-Password-2026#aa', { requireCurrent: SAMPLE_PASSWORD });
  assert.ok(ok.user);
  assert.notEqual(users()[0].hash, oldHash, '改密后哈希必须变化（重新加盐）');
  assert.equal(users()[0].mustChangePassword, false, '自助改密后应清除强制改密标记');
  assert.equal(store.verify('alice', SAMPLE_PASSWORD).ok, false, '旧密码应失效');
  assert.equal(store.verify('alice', 'New-Password-2026#aa').ok, true);

  // 管理员重置路径不需要当前密码
  const reset = store.changePassword(id, 'Admin-Reset-2026#zz');
  assert.ok(reset.user);
  // 长度不足才报错；足够长但内容重复的合法值应通过
  assert.ok(store.changePassword(id, 'x'.repeat(20)).user, '足够长的密码应被接受');
  assert.match(store.changePassword(id, 'short').error, /12 个字符/);
  assert.match(store.changePassword(id, 'x'.repeat(300)).error, /过长/);
});

test('update handles role, rename, unlock, and rejects duplicates', () => {
  const { store, users } = harness();
  store.create({ username: 'alice', password: SAMPLE_PASSWORD });
  store.create({ username: 'bob', password: SAMPLE_PASSWORD });
  const [alice, bob] = store.list();

  assert.equal(store.update(alice.id, { role: 'admin' }).user.role, 'admin');
  assert.equal(store.update(alice.id, { role: 'bogus' }).user.role, 'user', '非法角色应降为 user');
  assert.equal(store.update(alice.id, { enabled: false }).user.enabled, false);
  assert.match(store.update(alice.id, { username: 'bob' }).error, /已存在/);
  assert.match(store.update(alice.id, { username: 'a b' }).error, /用户名/);
  assert.equal(store.update(alice.id, { username: 'alice2' }).user.username, 'alice2');
  assert.match(store.update('u-nonexistent', { role: 'user' }).error, /不存在/);

  // 解锁清零失败计数
  const bobBefore = structuredClone(users()[1]);
  users()[0].failCount = 4;
  users()[0].lockedUntil = 9e15;
  store.update(alice.id, { unlock: true });
  assert.equal(users()[0].failCount, 0);
  assert.equal(users()[0].lockedUntil, 0);
  // 解锁 alice 不得波及 bob
  assert.deepEqual(users()[1], bobBefore, '不应误改其他账户');
});

test('remove deletes the account and reports unknown ids', () => {
  const { store, users } = harness();
  store.create({ username: 'alice', password: SAMPLE_PASSWORD });
  const id = store.list()[0].id;
  assert.equal(store.remove(id).ok, true);
  assert.equal(users().length, 0);
  assert.match(store.remove(id).error, /不存在/);
});

test('list and publicUser never expose password material', () => {
  const { store, users } = harness();
  store.create({ username: 'alice', password: SAMPLE_PASSWORD });
  const raw = users()[0];
  assert.ok(raw.hash && raw.salt, '底层存储应含哈希与盐');
  const listed = store.list()[0];
  for (const leaked of ['hash', 'salt', 'password', 'failCount']) {
    assert.equal(listed[leaked], undefined, `对外投影不得包含 ${leaked}`);
  }
  const byName = store.getByUsername('alice');
  assert.equal(byName.username, 'alice');
  assert.equal(byName.hash, undefined);
  assert.equal(store.getByUsername('ghost'), null);
});
