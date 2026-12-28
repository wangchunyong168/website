'use strict';
// node test-auth.js —— 邮箱验证码登录流程（内存存储 + 捕获验证码的假发信器）
const assert = require('assert');
const { handleApi } = require('./api');
const { signToken, verifyToken } = require('./auth');
const { createMemoryStore } = require('./store-memory');

const SECRET = 'test-secret-test-secret-test-secret-1234';

(async () => {
  const store = createMemoryStore();
  const sent = [];
  const mailer = { async sendCode(to, code) { sent.push({ to, code }); } };
  let now = Date.UTC(2026, 11, 28, 0, 0, 0);
  const api = (path, body, bearer) => handleApi({ path, bearer: bearer || '', invite: '', body }, { store, mailer, jwtSecret: SECRET, now });

  // 参数校验
  assert.strictEqual((await api('/auth/request', { email: 'nope' })).status, 400);
  assert.strictEqual((await api('/auth/request', { email: 'a@b' })).status, 400);

  // 发码 -> 登录（邮箱大小写与空格会被规范化）
  let r = await api('/auth/request', { email: '  Alice@Example.COM ' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].to, 'alice@example.com');
  assert.match(sent[0].code, /^\d{6}$/);

  // 冷却期内不能重发
  r = await api('/auth/request', { email: 'alice@example.com' });
  assert.strictEqual(r.status, 429);
  assert.strictEqual(sent.length, 1);

  // 错误验证码
  r = await api('/auth/verify', { email: 'alice@example.com', code: sent[0].code === '000000' ? '111111' : '000000' });
  assert.strictEqual(r.status, 401);

  // 正确验证码 -> 令牌
  r = await api('/auth/verify', { email: 'alice@example.com', code: sent[0].code });
  assert.strictEqual(r.status, 200);
  const token = r.json.token;
  const claims = verifyToken(token, SECRET, now);
  assert.ok(claims && /^[a-f0-9]{32}$/.test(claims.uid));
  assert.strictEqual(r.json.email, 'alice@example.com');

  // 验证码一次性
  r = await api('/auth/verify', { email: 'alice@example.com', code: sent[0].code });
  assert.strictEqual(r.status, 401);

  // 令牌可用于同步，且数据归属该用户
  const task = { id: 't1', type: 'task', title: 'hello', q: 2, week: '2026-12-28', updatedAt: now, role: '', date: '', done: false, rock: false };
  r = await api('/sync', { since: 0, changes: [task] }, token);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.items.length, 1);

  // 再次登录得到同一个用户（uid 不变），数据还在
  now += 2 * 60 * 1000;
  await api('/auth/request', { email: 'alice@example.com' });
  r = await api('/auth/verify', { email: 'alice@example.com', code: sent[1].code });
  assert.strictEqual(verifyToken(r.json.token, SECRET, now).uid, claims.uid);
  r = await api('/sync', { since: 0, changes: [] }, r.json.token);
  assert.strictEqual(r.json.items[0].id, 't1');

  // 另一个邮箱 = 另一个用户，数据隔离
  now += 2 * 60 * 1000;
  await api('/auth/request', { email: 'bob@example.com' });
  r = await api('/auth/verify', { email: 'bob@example.com', code: sent[2].code });
  const bob = r.json.token;
  assert.notStrictEqual(verifyToken(bob, SECRET, now).uid, claims.uid);
  r = await api('/sync', { since: 0, changes: [] }, bob);
  assert.strictEqual(r.json.items.length, 0);

  // 暴力猜测：5 次错误后即使码正确也被锁
  now += 2 * 60 * 1000;
  await api('/auth/request', { email: 'carol@example.com' });
  const good = sent[3].code;
  const bad = good === '123456' ? '654321' : '123456';
  for (let i = 0; i < 5; i++) assert.strictEqual((await api('/auth/verify', { email: 'carol@example.com', code: bad })).status, 401);
  assert.strictEqual((await api('/auth/verify', { email: 'carol@example.com', code: good })).status, 429);

  // 验证码过期
  now += 2 * 60 * 1000;
  await api('/auth/request', { email: 'dave@example.com' });
  now += 11 * 60 * 1000;
  assert.strictEqual((await api('/auth/verify', { email: 'dave@example.com', code: sent[4].code })).status, 401);

  // 每日上限：同一天最多 10 次
  let last;
  for (let i = 0; i < 12; i++) { now += 61 * 1000; last = await api('/auth/request', { email: 'erin@example.com' }); }
  assert.strictEqual(last.status, 429);
  assert.strictEqual(sent.filter((m) => m.to === 'erin@example.com').length, 10);

  // 令牌：篡改、过期、错密钥、alg=none 都不被接受
  const parts = token.split('.');
  const forged = parts[0] + '.' + Buffer.from(JSON.stringify({ sub: 'f'.repeat(32), exp: 9999999999 })).toString('base64url') + '.' + parts[2];
  assert.strictEqual(verifyToken(forged, SECRET, now), null);
  assert.strictEqual(verifyToken(token, 'other-secret-other-secret-other-1234', now), null);
  assert.strictEqual(verifyToken(token, SECRET, now + 31 * 24 * 3600 * 1000), null);
  const none = Buffer.from('{"alg":"none"}').toString('base64url') + '.' + parts[1] + '.';
  assert.strictEqual(verifyToken(none, SECRET, now), null);
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, forged)).status, 401);

  // 过期令牌访问同步 -> 401
  const old = signToken(claims.uid, 'alice@example.com', SECRET, now - 40 * 24 * 3600 * 1000);
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, old)).status, 401);

  // 未配置时的降级：没有 JWT_SECRET / 发信器 -> 503，而不是静默放行
  assert.strictEqual((await handleApi({ path: '/auth/request', body: { email: 'x@y.com' } }, { store, mailer, jwtSecret: '', now })).status, 503);
  assert.strictEqual((await handleApi({ path: '/auth/request', body: { email: 'x@y.com' } }, { store, mailer: null, jwtSecret: SECRET, now })).status, 503);

  // 旧的同步密钥仍然可用
  const key = 'a'.repeat(32) + '.' + 'S'.repeat(43);
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, key)).status, 200);

  // 未知路径
  assert.strictEqual(await api('/nope', {}), null);

  console.log('all auth tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
