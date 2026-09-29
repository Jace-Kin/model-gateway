'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, 'public', 'login.html'), 'utf8');
const changeHtml = fs.readFileSync(path.join(__dirname, 'public', 'login-change.html'), 'utf8');
const resetHtml = fs.readFileSync(path.join(__dirname, 'public', 'login-reset.html'), 'utf8');
const userHtml = fs.readFileSync(path.join(__dirname, 'public', 'login-user.html'), 'utf8');
const userChangeHtml = fs.readFileSync(path.join(__dirname, 'public', 'login-user-change.html'), 'utf8');
const userResetHtml = fs.readFileSync(path.join(__dirname, 'public', 'login-user-reset.html'), 'utf8');

test('login page uses a real same-origin credential form', () => {
  assert.match(html, /<form\b[^>]*\bid="login-form"/);
  assert.match(html, /<form\b[^>]*\bmethod="post"/);
  assert.match(html, /<form\b[^>]*\baction="\/admin\/login"/);
  assert.match(html, /<input\b[^>]*\bname="token"[^>]*\btype="password"/);
  assert.match(html, /<input\b[^>]*\bname="next"[^>]*\bvalue="\/admin"/);
  assert.match(html, /<button\b[^>]*\btype="submit"/);
  assert.match(html, /autocomplete="current-password"/);
  assert.match(html, /<label\b[^>]*\bfor="token"/);
});

test('login page contains no inline or external business JavaScript', () => {
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<\/script>/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /javascript\s*:/i);
  assert.doesNotMatch(html, /\bsrcdoc\s*=/i);
});

test('login page declares a strict CSP and disables unnecessary resources', () => {
  const csp = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(csp, 'login page must contain a Content-Security-Policy meta element');
  const policy = csp[1];
  assert.match(policy, /default-src 'self'/);
  assert.match(policy, /script-src 'none'/);
  assert.match(policy, /style-src 'self'/);
  assert.match(policy, /form-action 'self'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /base-uri 'none'/);
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|data:|https?:/i);
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\bstyle\s*=/i);
});

test('login page requests no caching and leaks no referrer', () => {
  assert.match(html, /<meta\s+http-equiv="Cache-Control"\s+content="no-store,\s*max-age=0"/i);
  assert.match(html, /<meta\s+http-equiv="Pragma"\s+content="no-cache"/i);
  assert.match(html, /<meta\s+name="referrer"\s+content="no-referrer"/i);
});

test('login page is accessible and contains only a same-origin next target', () => {
  assert.match(html, /<html\s+lang="zh-CN">/);
  assert.match(html, /<h1\b[^>]*id="login-title"/);
  assert.match(html, /aria-labelledby="login-title"/);
  assert.match(html, /aria-describedby="token-help"/);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.match(html, /href="\/admin\/assets\/login\.css"/);
  assert.equal((html.match(/name="next"/g) || []).length, 1);
});

test('login page links to the change-token and token-recovery pages', () => {
  assert.match(html, /href="\/admin\/login\/change"/);
  assert.match(html, /href="\/admin\/login\/reset"/);
  assert.match(html, /<nav\b[^>]*aria-label="其他操作"/);
});

test('change-token page requires the current token plus a confirmed new one', () => {
  assert.match(changeHtml, /<form\b[^>]*\bid="change-form"/);
  assert.match(changeHtml, /<form\b[^>]*\bmethod="post"/);
  assert.match(changeHtml, /<form\b[^>]*\baction="\/admin\/login\/change"/);
  // 三个字段：当前 Token / 新 Token / 确认新 Token
  assert.match(changeHtml, /<input\b[^>]*\bname="current"[^>]*\btype="password"/);
  assert.match(changeHtml, /<input\b[^>]*\bname="token"[^>]*\btype="password"/);
  assert.match(changeHtml, /<input\b[^>]*\bname="confirm"[^>]*\btype="password"/);
  assert.match(changeHtml, /autocomplete="current-password"/);
  assert.match(changeHtml, /autocomplete="new-password"/);
  assert.equal((changeHtml.match(/name="next"/g) || []).length, 1);
  // 必须说明强度要求，避免用户设了会被自动替换的弱值
  assert.match(changeHtml, /16\s*位/);
  assert.match(changeHtml, /admin\/password\/token/);
});

test('recovery page documents local recovery and offers no remote reset form', () => {
  // 关键安全约束：不得提供"不知道旧 Token 也能改"的自助重置入口
  assert.doesNotMatch(resetHtml, /<form\b/i);
  assert.doesNotMatch(resetHtml, /name="token"/);
  assert.doesNotMatch(resetHtml, /action="[^"]*rotate/i);
  // 但必须给出可操作的恢复路径
  assert.match(resetHtml, /config\.json/);
  assert.match(resetHtml, /gateway\.adminToken/);
  assert.match(resetHtml, /MODEL_GATEWAY_ADMIN_TOKEN/);
  assert.match(resetHtml, /重启|restart/i);
  assert.match(resetHtml, /href="\/admin\/login"/);
});

test('both auxiliary pages keep the strict no-script, no-cache, no-referrer posture', () => {
  for (const page of [changeHtml, resetHtml]) {
    assert.doesNotMatch(page, /<script\b/i, 'must not ship executable script');
    assert.doesNotMatch(page, /\son[a-z]+\s*=/i, 'must not use inline event handlers');
    assert.doesNotMatch(page, /javascript\s*:/i);
    assert.doesNotMatch(page, /\bsrcdoc\s*=/i);
    assert.match(page, /<meta\s+http-equiv="Content-Security-Policy"/i);
    assert.match(page, /script-src 'none'/);
    assert.match(page, /connect-src 'none'/);
    assert.match(page, /form-action 'self'/);
    assert.match(page, /<meta\s+name="referrer"\s+content="no-referrer"/i);
    assert.match(page, /<meta\s+http-equiv="Cache-Control"\s+content="no-store,\s*max-age=0"/i);
    assert.match(page, /href="\/admin\/assets\/login\.css"/);
    // 不外链第三方
    assert.doesNotMatch(page, /https?:\/\//i);
  }
});

test('user login page posts username and password to the user endpoint', () => {
  assert.match(userHtml, /<form\b[^>]*\bid="login-form"/);
  assert.match(userHtml, /<form\b[^>]*\bmethod="post"/);
  assert.match(userHtml, /<form\b[^>]*\baction="\/admin\/login\/user"/);
  assert.match(userHtml, /<input\b[^>]*\bname="username"[^>]*\btype="text"/);
  assert.match(userHtml, /<input\b[^>]*\bname="password"[^>]*\btype="password"/);
  assert.match(userHtml, /autocomplete="username"/);
  assert.match(userHtml, /autocomplete="current-password"/);
  assert.match(userHtml, /<label\b[^>]*\bfor="username"/);
  assert.equal((userHtml.match(/name="next"/g) || []).length, 1);
  // 口令不得用 text 类型暴露
  assert.doesNotMatch(userHtml, /<input\b[^>]*\bname="password"[^>]*\btype="text"/);
  // 提供自助改密与找回入口
  assert.match(userHtml, /href="\/admin\/login\/user\/change"/);
  assert.match(userHtml, /href="\/admin\/login\/user\/reset"/);
});

test('user change-password page verifies the current password before setting a new one', () => {
  assert.match(userChangeHtml, /<form\b[^>]*\baction="\/admin\/login\/user\/change"/);
  // 必须同时要求：用户名 + 当前密码 + 新密码 + 确认
  assert.match(userChangeHtml, /<input\b[^>]*\bname="username"/);
  assert.match(userChangeHtml, /<input\b[^>]*\bname="current"[^>]*\btype="password"/);
  assert.match(userChangeHtml, /<input\b[^>]*\bname="token"[^>]*\btype="password"/);
  assert.match(userChangeHtml, /<input\b[^>]*\bname="confirm"[^>]*\btype="password"/);
  assert.match(userChangeHtml, /minlength="12"/);
  assert.equal((userChangeHtml.match(/name="next"/g) || []).length, 1);
});

test('user recovery page offers no self-service reset form', () => {
  // 关键安全约束：账户由管理员统一管理，无验证身份的自助重置等于任何人都能改他人密码
  assert.doesNotMatch(userResetHtml, /<form\b/i);
  assert.doesNotMatch(userResetHtml, /name="password"/i);
  assert.doesNotMatch(userResetHtml, /name="username"/i);
  assert.match(userResetHtml, /联系管理员/);
  assert.match(userResetHtml, /锁定/, '应说明账户锁定机制');
  assert.match(userResetHtml, /href="\/admin\/login\/user"/);
});

test('user pages keep the strict no-script, no-inline-style, no-external posture', () => {
  for (const page of [userHtml, userChangeHtml, userResetHtml]) {
    assert.doesNotMatch(page, /<script\b/i);
    assert.doesNotMatch(page, /\son[a-z]+\s*=/i, 'must not use inline event handlers');
    assert.doesNotMatch(page, /\bstyle\s*=/i, 'must not use inline styles');
    assert.doesNotMatch(page, /javascript\s*:/i);
    assert.match(page, /<meta\s+http-equiv="Content-Security-Policy"/i);
    assert.match(page, /script-src 'none'/);
    assert.match(page, /connect-src 'none'/);
    assert.match(page, /form-action 'self'/);
    assert.match(page, /<meta\s+name="referrer"\s+content="no-referrer"/i);
    assert.match(page, /<meta\s+http-equiv="Cache-Control"\s+content="no-store,\s*max-age=0"/i);
    assert.match(page, /href="\/admin\/assets\/login\.css"/);
    assert.doesNotMatch(page, /https?:\/\//i, 'must not reference third parties');
  }
});
