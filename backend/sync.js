'use strict';
// 同步逻辑（与存储无关）。store 接口：
//   getMeta(uid) -> {hash} | null
//   claim(uid, hash) -> boolean        原子地创建账号，已存在返回 false
//   putItem(uid, item, srv) -> boolean 仅当 item.updatedAt 更新时写入，返回是否写入
//   listSince(uid, since) -> item[]    返回 srv >= since 的全部条目（含墓碑）
// 登录用的 KV 接口见 auth.js 顶部。
const crypto = require('crypto');
const { verifyToken } = require('./auth');

const MAX_CHANGES = 100;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^([a-f0-9]{32})\.([A-Za-z0-9_-]{32,64})$/;
const CURSOR_MARGIN_MS = 5000; // 游标回退，容忍并发写入的时间差；重复返回无害（客户端按 updatedAt 合并）

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// 只保留已知字段并校验；不合法返回 null
function sanitize(it, now) {
  if (!it || typeof it !== 'object' || !ID_RE.test(it.id)) return null;
  const type = it.type;
  if (type !== 'task' && type !== 'role' && type !== 'note') return null;
  const updatedAt = Number(it.updatedAt);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || updatedAt > now + 86400000) return null;
  const out = { id: it.id, type, updatedAt };
  if (it.deleted === true) return Object.assign(out, { deleted: true });
  if (type === 'task') {
    const title = str(it.title, 200).trim();
    const q = Number(it.q);
    if (!title || ![1, 2, 3, 4].includes(q) || !DATE_RE.test(it.week)) return null;
    return Object.assign(out, {
      title, q, week: it.week,
      role: ID_RE.test(it.role) ? it.role : '',
      date: DATE_RE.test(it.date) ? it.date : '',
      done: it.done === true, rock: it.rock === true,
    });
  }
  if (type === 'role') {
    const name = str(it.name, 40).trim();
    if (!name) return null;
    return Object.assign(out, {
      name, color: /^#[0-9a-fA-F]{6}$/.test(it.color) ? it.color : '#2563eb',
      order: Number.isInteger(it.order) ? it.order : 0,
    });
  }
  if (!DATE_RE.test(it.week)) return null;
  return Object.assign(out, { week: it.week, text: str(it.text, 5000) });
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const reply = (status, json) => ({ status, json });

async function authenticate(store, bearer, invite, inviteCode, jwtSecret, now) {
  // 邮箱登录的 JWT（三段）优先；否则按同步密钥（uid.secret）处理
  if (jwtSecret && String(bearer || '').split('.').length === 3) {
    const t = verifyToken(bearer, jwtSecret, now);
    if (!t || !t.email) return null;
    // 令牌版本号必须与账号当前版本一致：改密码/重置密码后，旧令牌立即失效
    const u = await store.getKV('auth#email#' + t.email, '#');
    return u && u.uid === t.uid && (u.ver || 0) === t.ver ? { uid: t.uid } : null;
  }
  const m = KEY_RE.exec(bearer || '');
  if (!m) return null;
  const [, uid, secret] = m;
  const hash = sha256(secret);
  let meta = await store.getMeta(uid);
  if (!meta) {
    if (inviteCode && invite !== inviteCode) return { forbidden: true };
    if (await store.claim(uid, hash)) return { uid };
    meta = await store.getMeta(uid); // 并发创建：别人先占了，按已有账号校验
  }
  return meta && same(meta.hash, hash) ? { uid } : null;
}

async function handleSync(store, { bearer, invite, body }, { inviteCode = '', jwtSecret = '', now = Date.now() } = {}) {
  const auth = await authenticate(store, bearer, invite, inviteCode, jwtSecret, now);
  if (!auth) return reply(401, { error: 'invalid key' });
  if (auth.forbidden) return reply(403, { error: 'invite code required' });

  const since = Number(body && body.since) || 0;
  const changes = Array.isArray(body && body.changes) ? body.changes : [];
  if (changes.length > MAX_CHANGES) return reply(413, { error: 'too many changes' });

  for (const raw of changes) {
    const it = sanitize(raw, now);
    if (it) await store.putItem(auth.uid, it, now);
  }
  const items = await store.listSince(auth.uid, since);
  return reply(200, { items, cursor: Math.max(now - CURSOR_MARGIN_MS, 0) });
}

module.exports = { handleSync, sanitize, MAX_CHANGES };
