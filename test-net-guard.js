'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeAddress,
  isLoopback,
  isPrivate,
  matchesCidr,
  isAddressAllowed,
  clientAddress,
} = require('./lib/net-guard');

test('normalizeAddress strips IPv4-mapped IPv6, ports and zone ids', () => {
  assert.equal(normalizeAddress('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeAddress('::ffff:192.168.1.10'), '192.168.1.10');
  assert.equal(normalizeAddress('127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeAddress('192.168.1.10:54321'), '192.168.1.10');
  assert.equal(normalizeAddress('[::1]:8080'), '::1');
  assert.equal(normalizeAddress('fe80::1%eth0'), 'fe80::1');
  assert.equal(normalizeAddress('  10.0.0.5  '), '10.0.0.5');
  assert.equal(normalizeAddress(''), '');
  assert.equal(normalizeAddress(null), '');
});

test('isLoopback and isPrivate classify addresses', () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('127.5.6.7'), true);
  assert.equal(isLoopback('192.168.1.1'), false);
  assert.equal(isLoopback('10.0.0.1'), false);

  assert.equal(isPrivate('10.1.2.3'), true);
  assert.equal(isPrivate('172.16.0.1'), true);
  assert.equal(isPrivate('172.32.0.1'), false, '172.32 不在私有段');
  assert.equal(isPrivate('192.168.5.5'), true);
  assert.equal(isPrivate('169.254.1.1'), true);
  assert.equal(isPrivate('100.64.0.1'), true, 'CGNAT');
  assert.equal(isPrivate('8.8.8.8'), false);
  assert.equal(isPrivate('fd00::1'), true);
  assert.equal(isPrivate('2001:db8::1'), false);
  assert.equal(isPrivate('::ffff:10.0.0.1'), true);
});

test('matchesCidr handles IPv4 exact, CIDR ranges and /0', () => {
  assert.equal(matchesCidr('192.168.1.10', '192.168.1.10'), true);
  assert.equal(matchesCidr('192.168.1.11', '192.168.1.10'), false);
  assert.equal(matchesCidr('192.168.1.55', '192.168.1.0/24'), true);
  assert.equal(matchesCidr('192.168.2.55', '192.168.1.0/24'), false);
  assert.equal(matchesCidr('10.1.2.3', '10.0.0.0/8'), true);
  assert.equal(matchesCidr('11.1.2.3', '10.0.0.0/8'), false);
  assert.equal(matchesCidr('8.8.8.8', '0.0.0.0/0'), true, '/0 应匹配所有 IPv4');
  assert.equal(matchesCidr('172.16.5.5', '172.16.5.5/32'), true);
  assert.equal(matchesCidr('172.16.5.5', '172.16.5.0/24'), true);
});

test('matchesCidr handles IPv6 including compressed forms', () => {
  assert.equal(matchesCidr('2001:db8::1', '2001:db8::/32'), true);
  assert.equal(matchesCidr('2001:dbf::1', '2001:db8::/32'), false);
  assert.equal(matchesCidr('fd00::5', 'fd00::/8'), true);
  assert.equal(matchesCidr('2001:db8::1', '2001:db8::1'), true);
  // 压缩写法与完整写法应等价
  assert.equal(matchesCidr('2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8::/32'), true);
  assert.equal(matchesCidr('::1', '::1/128'), true);
});

test('matchesCidr rejects malformed rules instead of throwing', () => {
  assert.equal(matchesCidr('1.2.3.4', ''), false);
  assert.equal(matchesCidr('1.2.3.4', 'not-an-ip'), false);
  assert.equal(matchesCidr('1.2.3.4', '1.2.3.4/33'), false, 'IPv4 掩码超过 32 应拒绝');
  assert.equal(matchesCidr('::1', '::1/129'), false, 'IPv6 掩码超过 128 应拒绝');
  assert.equal(matchesCidr('1.2.3.4', '1.2.3.4/-1'), false);
  assert.equal(matchesCidr('', '10.0.0.0/8'), false);
});

test('isAddressAllowed treats an empty rule list as unrestricted', () => {
  assert.deepEqual(isAddressAllowed('1.2.3.4', []), { allowed: true, reason: 'no-rules' });
  assert.deepEqual(isAddressAllowed('1.2.3.4', null), { allowed: true, reason: 'no-rules' });
  assert.equal(isAddressAllowed('1.2.3.4', ['10.0.0.0/8']).allowed, false);
  const ok = isAddressAllowed('10.1.2.3', ['192.168.0.0/16', '10.0.0.0/8']);
  assert.equal(ok.allowed, true);
  assert.equal(ok.rule, '10.0.0.0/8');
  // 空白规则项不应放行一切
  assert.equal(isAddressAllowed('1.2.3.4', ['', '  ']).allowed, false);
});

test('clientAddress trusts X-Forwarded-For only from configured proxies', () => {
  const makeReq = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

  // 未配置可信代理：一律用直连地址，忽略伪造的 XFF
  const direct = clientAddress(makeReq('10.0.0.9', { 'x-forwarded-for': '1.2.3.4' }));
  assert.equal(direct.ip, '10.0.0.9');
  assert.equal(direct.viaProxy, false);

  // 可信代理：采信 XFF 最左项
  const viaProxy = clientAddress(makeReq('10.0.0.9', { 'x-forwarded-for': '203.0.113.7, 10.0.0.9' }), ['10.0.0.0/8']);
  assert.equal(viaProxy.ip, '203.0.113.7');
  assert.equal(viaProxy.viaProxy, true);

  // 非可信来源携带 XFF：一律忽略（防伪造绕过白名单）
  const spoofed = clientAddress(makeReq('1.2.3.4', { 'x-forwarded-for': '10.0.0.5' }), ['10.0.0.0/8']);
  assert.equal(spoofed.ip, '1.2.3.4', '非可信来源的 XFF 不得被采信');
  assert.equal(spoofed.viaProxy, false);

  // 可信代理但没有 XFF 头：回退直连
  const noXff = clientAddress(makeReq('10.0.0.9', {}), ['10.0.0.0/8']);
  assert.equal(noXff.ip, '10.0.0.9');
  assert.equal(noXff.viaProxy, false);
});
