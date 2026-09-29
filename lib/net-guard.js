'use strict';

// ============ 网络层防护：IP 判定与白名单 ============
// 远程开放工作台时，仅凭账号密码不足以守住入口：凭据在明文 HTTP 上可被嗅探、
// 攻击者可对所有账户轮番爆破。这里提供与账号体系正交的"网络准入"能力：
//   · IP 归一化（剥离 ::ffff: 前缀、IPv4-mapped IPv6）
//   · CIDR 匹配（IPv4 与 IPv6，支持 /0 ~ /128）
//   · 白名单判定：命中任一规则即放行；空列表=不限制
//   · 可信代理：仅当请求来自可信代理网段时才采信 X-Forwarded-For
//
// 设计取舍：白名单为空时"不限制"是可用性优先的选择；因此把"远程开放且白名单为空"
// 作为需要显式确认的状态暴露在就绪报告与告警里，而不是静默放行。

const net = require('node:net');

// 归一化：::ffff:127.0.0.1 → 127.0.0.1；去掉 IPv6 zone id
function normalizeAddress(raw) {
  if (!raw) return '';
  let address = String(raw).trim().toLowerCase();
  if (!address) return '';
  // 取 "for:port" 形式里的地址部分（IPv4 与裸 IPv6 都要处理）
  if (address.startsWith('[')) {
    const close = address.indexOf(']');
    if (close > 0) address = address.slice(1, close);
  } else if (net.isIPv4(address) === false && address.split(':').length === 2) {
    // 形如 a.b.c.d:port（net.isIPv4 对带端口的串返回 false）
    const [maybeIp, maybePort] = address.split(':');
    if (/^\d{1,5}$/.test(maybePort) && net.isIPv4(maybeIp)) address = maybeIp;
  }
  const zone = address.indexOf('%');
  if (zone > 0) address = address.slice(0, zone);
  if (address.startsWith('::ffff:') && net.isIPv4(address.slice(7))) address = address.slice(7);
  if (address === '::ffff:127.0.0.1') return '127.0.0.1';
  return address;
}

function isLoopback(address) {
  const a = normalizeAddress(address);
  return a === '127.0.0.1' || a === '::1' || a.startsWith('127.');
}

function isPrivate(address) {
  const a = normalizeAddress(address);
  if (net.isIPv4(a)) {
    const [o1, o2] = a.split('.').map(Number);
    if (o1 === 10) return true;
    if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
    if (o1 === 192 && o2 === 168) return true;
    if (o1 === 169 && o2 === 254) return true; // 链路本地
    if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // CGNAT
    return false;
  }
  if (net.isIPv6(a)) {
    if (a === '::1') return true;
    if (a.startsWith('fc') || a.startsWith('fd')) return true; // ULA
    if (a.startsWith('fe80')) return true; // link-local
    if (a.startsWith('::ffff:')) return isPrivate(a.slice(7));
    return false;
  }
  return false;
}

// IPv4 → 32 位整数
function ipv4ToInt(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

// IPv6 → BigInt（展开 :: 与 ::ffff: 映射）
function ipv6ToBigInt(address) {
  let a = address;
  if (a.startsWith('::ffff:') && net.isIPv4(a.slice(7))) a = `::${a.slice(7).split('.').map((n) => n.toString(16).padStart(2, '0')).join('')}`;
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const expand = (part) => (part ? part.split(':').filter(Boolean) : []);
  const head = expand(halves[0]);
  const tail = halves.length === 2 ? expand(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = halves.length === 2 ? [...head, ...Array(fill).fill('0'), ...tail] : head;
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  return value;
}

// 判断 address 是否落在 cidr（支持 "1.2.3.4" 精确、"10.0.0.0/8"、"2001:db8::/32"）
function matchesCidr(address, cidr) {
  const raw = String(cidr || '').trim();
  if (!raw) return false;
  const [range, bitsRaw] = raw.split('/');
  // 注意：target 是"被检测的地址"，base 才是规则里的网段——两者不能颠倒
  const target = normalizeAddress(address);
  if (!target) return false;
  const isV4 = net.isIPv4(target);
  const isV6 = net.isIPv6(target);
  if (!isV4 && !isV6) return false;

  if (bitsRaw !== undefined) {
    const bits = Number(bitsRaw);
    const max = isV4 ? 32 : 128;
    if (!Number.isInteger(bits) || bits < 0 || bits > max) return false;
    if (isV4) {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      const targetInt = ipv4ToInt(target);
      const baseInt = ipv4ToInt(normalizeAddress(range));
      if (targetInt === null || baseInt === null) return false;
      // 用无符号比较：位与在 JS 中可能产出负数，严格相等会误判
      return ((targetInt & mask) >>> 0) === ((baseInt & mask) >>> 0);
    }
    const full = ipv6ToBigInt(target);
    const base = ipv6ToBigInt(normalizeAddress(range));
    if (full === null || base === null) return false;
    const shift = BigInt(128 - bits);
    return (full >> shift) === (base >> shift);
  }
  // 无掩码：精确匹配
  return target === normalizeAddress(range);
}

// 从规则列表判定：空列表 = 不限制（不拦截）
function isAddressAllowed(address, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return { allowed: true, reason: 'no-rules' };
  const target = normalizeAddress(address);
  if (!target) return { allowed: false, reason: 'unparsable' };
  for (const rule of rules) {
    if (matchesCidr(target, rule)) return { allowed: true, reason: 'matched', rule };
  }
  return { allowed: false, reason: 'not-listed' };
}

// 取真实客户端 IP：默认直连地址；仅当直连属可信代理网段时才采信 X-Forwarded-For 最左项
function clientAddress(req, trustedProxies = []) {
  const direct = normalizeAddress(req.socket && req.socket.remoteAddress);
  if (!Array.isArray(trustedProxies) || trustedProxies.length === 0) return { ip: direct, viaProxy: false };
  const directAllowed = isAddressAllowed(direct, trustedProxies);
  if (!directAllowed.allowed) return { ip: direct, viaProxy: false };
  const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  if (!forwarded) return { ip: direct, viaProxy: false };
  return { ip: normalizeAddress(forwarded) || direct, viaProxy: true };
}

module.exports = {
  normalizeAddress,
  isLoopback,
  isPrivate,
  matchesCidr,
  isAddressAllowed,
  clientAddress,
};
