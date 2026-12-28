'use strict';
// 邮箱验证码登录 + JWT。store 需要 KV 接口：getKV / putKV / putKVIfAbsent（见 store-*.js）
//
// 存储布局（与业务数据同表，pk 用前缀区分，不会与 32 位十六进制的用户 uid 冲突）：
//   auth#email#<email> / '#'  -> {uid, created}          邮箱 -> 用户
//   auth#code#<email>  / '#'  -> {hash, exp, tries, sentAt, day, count}   验证码状态与发送限流
const crypto = require('crypto');

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_TRIES = 5;
const DAILY_MAX = 10; // 单个邮箱每天最多发送次数，防止被用来轰炸他人邮箱
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;

const EMAIL_RE = /^[^\s@<>"',;:()\\]+@[^\s@<>"',;:()\\]+\.[^\s@<>"',;:()\\]{2,}$/;
const UID_RE = /^[a-f0-9]{32}$/;
const HEAD = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

const normEmail = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
const validEmail = (e) => e.length <= 254 && EMAIL_RE.test(e);
const hmac = (secret, s) => crypto.createHmac('sha256', secret).update(s).digest();
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);
const reply = (status, json) => ({ status, json });

function signToken(uid, email, secret, now) {
  const body = Buffer.from(JSON.stringify({ sub: uid, email, iat: Math.floor(now / 1000), exp: Math.floor((now + TOKEN_TTL_MS) / 1000) })).toString('base64url');
  return HEAD + '.' + body + '.' + hmac(secret, HEAD + '.' + body).toString('base64url');
}

// 返回 {uid, email} 或 null。头部固定为 HS256，不读取令牌里声明的算法。
function verifyToken(token, secret, now) {
  const p = String(token || '').split('.');
  if (p.length !== 3 || p[0] !== HEAD) return null;
  const got = Buffer.from(p[2], 'base64url');
  if (!same(got, hmac(secret, p[0] + '.' + p[1]))) return null;
  let c;
  try { c = JSON.parse(Buffer.from(p[1], 'base64url').toString()); } catch (e) { return null; }
  if (!c || !UID_RE.test(c.sub) || !(c.exp * 1000 > now)) return null;
  return { uid: c.sub, email: c.email };
}

const codeHash = (secret, email, code) => hmac(secret, 'code:' + email + ':' + code);

async function requestCode(store, mailer, { email }, { secret, now }) {
  const e = normEmail(email);
  if (!validEmail(e)) return reply(400, { error: 'invalid email' });
  const key = 'auth#code#' + e;
  const rec = (await store.getKV(key, '#')) || {};
  if (rec.sentAt && now - rec.sentAt < RESEND_MS) {
    return reply(429, { error: 'too frequent', retryAfter: Math.ceil((RESEND_MS - (now - rec.sentAt)) / 1000) });
  }
  const day = new Date(now).toISOString().slice(0, 10);
  const count = rec.day === day ? rec.count || 0 : 0;
  if (count >= DAILY_MAX) return reply(429, { error: 'daily limit reached', retryAfter: 3600 });

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await store.putKV(key, '#', { hash: codeHash(secret, e, code).toString('hex'), exp: now + CODE_TTL_MS, tries: 0, sentAt: now, day, count: count + 1 });
  try {
    await mailer.sendCode(e, code);
  } catch (err) {
    console.error('send mail failed:', err && err.message);
    return reply(502, { error: 'mail failed' });
  }
  return reply(200, { ok: true, ttl: Math.floor(CODE_TTL_MS / 1000) });
}

async function verifyCode(store, { email, code }, { secret, now }) {
  const e = normEmail(email);
  const c = typeof code === 'string' ? code.trim() : '';
  if (!validEmail(e) || !/^\d{6}$/.test(c)) return reply(400, { error: 'invalid input' });
  const key = 'auth#code#' + e;
  const rec = await store.getKV(key, '#');
  if (!rec || !rec.hash || now > rec.exp) return reply(401, { error: 'code expired or invalid' });
  if (rec.tries >= MAX_TRIES) return reply(429, { error: 'too many attempts' });

  rec.tries += 1; // 先记次数再比对，避免并发猜测绕过上限
  await store.putKV(key, '#', rec);
  if (!same(Buffer.from(rec.hash, 'hex'), codeHash(secret, e, c))) return reply(401, { error: 'code expired or invalid' });

  // 验证通过：作废验证码，但保留发送限流字段
  await store.putKV(key, '#', { exp: 0, tries: 0, sentAt: rec.sentAt, day: rec.day, count: rec.count });

  const ekey = 'auth#email#' + e;
  let user = await store.getKV(ekey, '#');
  if (!user) {
    const fresh = { uid: crypto.randomBytes(16).toString('hex'), created: now };
    user = (await store.putKVIfAbsent(ekey, '#', fresh)) ? fresh : await store.getKV(ekey, '#');
  }
  return reply(200, { token: signToken(user.uid, e, secret, now), email: e });
}

module.exports = { requestCode, verifyCode, signToken, verifyToken, normEmail, validEmail };
