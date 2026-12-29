'use strict';
// 邮箱注册/登录：密码登录为主，邮箱验证码用于「注册验证 / 找回密码 / 验证码登录（备选）」。
// store 需要 KV 接口：getKV / putKV / putKVIfAbsent（见 store-*.js）
//
// 存储布局（与业务数据同表，pk 用前缀区分，不会与 32 位十六进制的用户 uid 冲突）：
//   auth#email#<email> / '#'  -> {uid, created, ver, pw?}   邮箱 -> 用户；pw = scrypt 哈希；ver = 令牌版本号
//   auth#code#<email>  / '#'  -> {hash, exp, tries, sentAt, day, count}   验证码状态与发送限流
//   auth#fail#<email>  / '#'  -> {n, until}                  密码登录的失败计数与锁定
//
// 令牌版本号 ver：改密码/重置密码时加一，旧令牌立即失效（见 sync.js 的校验）。
// 没有 ver 字段的旧账号、旧令牌一律按 0 处理，所以升级前的账号和登录态不受影响。
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_TRIES = 5;
const DAILY_MAX = 10; // 单个邮箱每天最多发送次数，防止被用来轰炸他人邮箱
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;

const PW_MIN = 8;
const PW_MAX = 128;
const FAIL_LIMIT = 5; // 连续失败每满 5 次锁定一次，时长翻倍：15 分钟、30 分钟……最长 24 小时
const LOCK_BASE_MS = 15 * 60 * 1000;
const LOCK_MAX_MS = 24 * 3600 * 1000;
// 哈希参数写进每条记录，以后调整成本时旧密码仍可验证。测试环境允许调低以加快速度。
const COST = process.env.NODE_ENV === 'test' && process.env.AUTH_SCRYPT_N
  ? { N: Number(process.env.AUTH_SCRYPT_N), r: 8, p: 1 }
  : { N: 32768, r: 8, p: 1 };

const EMAIL_RE = /^[^\s@<>"',;:()\\]+@[^\s@<>"',;:()\\]+\.[^\s@<>"',;:()\\]{2,}$/;
const UID_RE = /^[a-f0-9]{32}$/;
const HEAD = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

const normEmail = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
const validEmail = (e) => e.length <= 254 && EMAIL_RE.test(e);
const normPw = (p) => (typeof p === 'string' ? p.normalize('NFKC') : '');
const validPw = (p) => p.length >= PW_MIN && p.length <= PW_MAX;
const hmac = (secret, s) => crypto.createHmac('sha256', secret).update(s).digest();
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);
const reply = (status, json) => ({ status, json });

// ---------- 令牌 ----------
function signToken(uid, email, secret, now, ver = 0) {
  const body = Buffer.from(JSON.stringify({ sub: uid, email, ver, iat: Math.floor(now / 1000), exp: Math.floor((now + TOKEN_TTL_MS) / 1000) })).toString('base64url');
  return HEAD + '.' + body + '.' + hmac(secret, HEAD + '.' + body).toString('base64url');
}

// 返回 {uid, email, ver} 或 null。头部固定为 HS256，不读取令牌里声明的算法。
function verifyToken(token, secret, now) {
  const p = String(token || '').split('.');
  if (p.length !== 3 || p[0] !== HEAD) return null;
  const got = Buffer.from(p[2], 'base64url');
  if (!same(got, hmac(secret, p[0] + '.' + p[1]))) return null;
  let c;
  try { c = JSON.parse(Buffer.from(p[1], 'base64url').toString()); } catch (e) { return null; }
  if (!c || !UID_RE.test(c.sub) || !(c.exp * 1000 > now)) return null;
  return { uid: c.sub, email: c.email, ver: Number.isInteger(c.ver) ? c.ver : 0 };
}

// ---------- 密码 ----------
const scryptOpts = (c) => ({ N: c.N, r: c.r, p: c.p, maxmem: 128 * c.N * c.r * 2 });
const DUMMY = { salt: '00'.repeat(16), hash: '00'.repeat(32), N: COST.N, r: COST.r, p: COST.p };

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(pw, salt, 32, scryptOpts(COST));
  return { salt: salt.toString('hex'), hash: h.toString('hex'), N: COST.N, r: COST.r, p: COST.p };
}

// 账号不存在或没设置密码时也做一次同等代价的计算，避免靠响应时间判断邮箱是否注册
async function checkPassword(pw, rec) {
  const p = rec || DUMMY;
  const h = await scrypt(pw, Buffer.from(p.salt, 'hex'), 32, scryptOpts(p));
  return same(h, Buffer.from(p.hash, 'hex')) && !!rec;
}

const session = (user, email, secret, now) => ({
  token: signToken(user.uid, email, secret, now, user.ver || 0), email, hasPassword: !!user.pw,
});

// ---------- 验证码 ----------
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

// 验证码正确后：
//   带 password  -> 注册（新邮箱）或重置密码（已有账号：令牌版本号加一，其他设备的登录全部失效）
//   不带 password -> 验证码登录（不改任何账号数据）
async function verifyCode(store, { email, code, password }, { secret, now }) {
  const e = normEmail(email);
  const c = typeof code === 'string' ? code.trim() : '';
  if (!validEmail(e) || !/^\d{6}$/.test(c)) return reply(400, { error: 'invalid input' });
  let pw = null;
  if (password !== undefined && password !== null && password !== '') {
    pw = normPw(password);
    if (!validPw(pw)) return reply(400, { error: 'weak password' }); // 先校验，避免输错密码白白消耗验证码
  }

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
  let created = false;
  if (!user) {
    const fresh = { uid: crypto.randomBytes(16).toString('hex'), created: now, ver: 0 };
    if (pw) fresh.pw = await hashPassword(pw);
    if (await store.putKVIfAbsent(ekey, '#', fresh)) { user = fresh; created = true; } else user = await store.getKV(ekey, '#');
  }
  if (pw && !created) {
    user.pw = await hashPassword(pw);
    user.ver = (user.ver || 0) + 1;
    await store.putKV(ekey, '#', user);
  }
  if (pw) await store.putKV('auth#fail#' + e, '#', { n: 0, until: 0 }); // 证明了邮箱所有权，同时解除锁定
  return reply(200, session(user, e, secret, now));
}

// ---------- 密码登录 ----------
async function login(store, { email, password }, { secret, now }) {
  const e = normEmail(email);
  const pw = normPw(password);
  if (!validEmail(e) || !pw || pw.length > PW_MAX) return reply(400, { error: 'invalid input' });

  const fkey = 'auth#fail#' + e;
  const f = (await store.getKV(fkey, '#')) || { n: 0, until: 0 };
  if (f.until > now) return reply(429, { error: 'too many attempts', retryAfter: Math.ceil((f.until - now) / 1000) });

  const user = await store.getKV('auth#email#' + e, '#');
  if (!(await checkPassword(pw, user && user.pw))) {
    // 不存在的邮箱也同样计数，使「锁定」本身不泄露邮箱是否注册
    const n = (f.n || 0) + 1;
    const next = { n, until: 0 };
    if (n % FAIL_LIMIT === 0) next.until = now + Math.min(LOCK_BASE_MS * 2 ** (n / FAIL_LIMIT - 1), LOCK_MAX_MS);
    await store.putKV(fkey, '#', next);
    return reply(401, { error: 'invalid credentials' });
  }
  if (f.n) await store.putKV(fkey, '#', { n: 0, until: 0 });
  return reply(200, session(user, e, secret, now));
}

module.exports = { requestCode, verifyCode, login, signToken, verifyToken, normEmail, validEmail };
