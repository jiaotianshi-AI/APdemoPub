'use strict';
// 单一访问口令 + 签名 cookie（只发给 /chat，和主应用账号无关）
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DAYS = 30, MAX_FAILS = 10, WINDOW_MS = 15 * 60000;

function createAuth({ password, dataDir, secure }) {
  const secretFile = path.join(dataDir, 'cookie.secret');
  if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32), { mode: 0o600 });
  // 改口令后旧的登录自动失效
  const key = crypto.createHmac('sha256', fs.readFileSync(secretFile)).update(password).digest();
  const sign = (v) => crypto.createHmac('sha256', key).update(v).digest('base64url');
  const same = (a, b) => {
    const h = (x) => crypto.createHash('sha256').update(x).digest();
    return crypto.timingSafeEqual(h(a), h(b));
  };
  const cookie = (value, maxAge) => `chat_auth=${value}; Path=/chat; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  let fails = [];

  return {
    loggedIn(req) {
      const m = /(?:^|;\s*)chat_auth=(\d+)\.([\w-]+)/.exec(req.headers.cookie || '');
      return Boolean(m) && Number(m[1]) > Date.now() && same(m[2], sign(m[1]));
    },
    login(input) {
      const now = Date.now();
      fails = fails.filter((t) => now - t < WINDOW_MS);
      if (fails.length >= MAX_FAILS) return { status: 429, error: '错误次数太多，请 15 分钟后再试。' };
      if (typeof input !== 'string' || !same(input, password)) { fails.push(now); return { status: 401, error: '口令不对。' }; }
      const exp = String(now + DAYS * 86400000);
      return { status: 200, cookie: cookie(`${exp}.${sign(exp)}`, DAYS * 86400) };
    },
    logoutCookie: () => cookie('', 0)
  };
}

module.exports = { createAuth };
