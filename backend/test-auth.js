'use strict';
// node test-auth.js —— 邮箱验证码登录流程（内存存储 + 捕获验证码的假发信器）
process.env.NODE_ENV = 'test';
process.env.AUTH_SCRYPT_N = '1024';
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

  // ======== 密码登录 ========
  const PW = 'correct horse battery';
  const reqCode = async (email) => { now += 61 * 1000; const rr = await api('/auth/request', { email }); assert.strictEqual(rr.status, 200); return sent[sent.length - 1].code; };

  // 注册：验证码 + 密码 -> 账号，之后可用密码登录
  let c = await reqCode('pat@example.com');
  r = await api('/auth/verify', { email: 'pat@example.com', code: c, password: PW });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.hasPassword, true);
  const patV0 = r.json.token;
  const patUid = verifyToken(patV0, SECRET, now).uid;
  r = await api('/auth/login', { email: 'Pat@Example.com', password: PW });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(verifyToken(r.json.token, SECRET, now).uid, patUid);
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, r.json.token)).status, 200);

  // 弱密码被拒，且不消耗验证码
  c = await reqCode('quinn@example.com');
  assert.strictEqual((await api('/auth/verify', { email: 'quinn@example.com', code: c, password: 'short' })).status, 400);
  assert.strictEqual((await api('/auth/verify', { email: 'quinn@example.com', code: c, password: 'x'.repeat(129) })).status, 400);
  assert.strictEqual((await api('/auth/verify', { email: 'quinn@example.com', code: c, password: PW })).status, 200);

  // 错误密码与不存在的邮箱：同样的 401，没有区别
  const badLogin = await api('/auth/login', { email: 'pat@example.com', password: 'wrong-password-1' });
  const ghost = await api('/auth/login', { email: 'nobody@example.com', password: 'wrong-password-1' });
  assert.deepStrictEqual([badLogin.status, badLogin.json], [401, { error: 'invalid credentials' }]);
  assert.deepStrictEqual([ghost.status, ghost.json], [401, { error: 'invalid credentials' }]);
  assert.strictEqual((await api('/auth/login', { email: 'bad', password: PW })).status, 400);
  assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: '' })).status, 400);

  // 锁定：连续失败 5 次（上面已失败 1 次，再 4 次）后，正确密码也被拒；验证码登录不受影响
  for (let i = 0; i < 4; i++) assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: 'wrong-password-' + i })).status, 401);
  r = await api('/auth/login', { email: 'pat@example.com', password: PW });
  assert.strictEqual(r.status, 429);
  assert.ok(r.json.retryAfter > 800 && r.json.retryAfter <= 900, 'retryAfter=' + r.json.retryAfter);
  c = await reqCode('pat@example.com');
  assert.strictEqual((await api('/auth/verify', { email: 'pat@example.com', code: c })).status, 200); // 备选：验证码登录

  // 锁定到期后恢复，成功登录会清零失败计数
  now += 16 * 60 * 1000;
  assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: PW })).status, 200);
  for (let i = 0; i < 4; i++) assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: 'nope-nope-' + i })).status, 401);
  assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: PW })).status, 200, '4 次失败后成功登录，不应被锁');

  // 找回密码：已有账号 + 新密码 -> 令牌版本号加一，旧令牌立即失效，旧密码不能用，新密码可用，uid 不变
  const patOld = (await api('/auth/login', { email: 'pat@example.com', password: PW })).json.token;
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, patOld)).status, 200);
  c = await reqCode('pat@example.com');
  r = await api('/auth/verify', { email: 'pat@example.com', code: c, password: 'brand new passphrase' });
  assert.strictEqual(r.status, 200);
  const patNew = r.json.token;
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, patOld)).status, 401);
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, patV0)).status, 401);
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, patNew)).status, 200);
  assert.strictEqual(verifyToken(patNew, SECRET, now).uid, patUid);
  assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: PW })).status, 401);
  assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: 'brand new passphrase' })).status, 200);

  // 重置密码会解除锁定
  for (let i = 0; i < 5; i++) await api('/auth/login', { email: 'pat@example.com', password: 'nope-nope-' + i });
  assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: 'brand new passphrase' })).status, 429);
  c = await reqCode('pat@example.com');
  assert.strictEqual((await api('/auth/verify', { email: 'pat@example.com', code: c, password: 'another passphrase 1' })).status, 200);
  assert.strictEqual((await api('/auth/login', { email: 'pat@example.com', password: 'another passphrase 1' })).status, 200);

  // 不带密码的验证码登录不改账号：不加版本号，已有令牌仍然有效
  const before = (await api('/auth/login', { email: 'pat@example.com', password: 'another passphrase 1' })).json.token;
  c = await reqCode('pat@example.com');
  assert.strictEqual((await api('/auth/verify', { email: 'pat@example.com', code: c })).status, 200);
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, before)).status, 200);

  // ======== 兼容升级前的账号：没有 pw / ver 字段，令牌也没有 ver 声明 ========
  const legacyUid = 'e'.repeat(32);
  await store.putKV('auth#email#legacy@example.com', '#', { uid: legacyUid, created: 1 }); // 旧格式
  const nodeCrypto = require('crypto');
  const lhead = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const lbody = Buffer.from(JSON.stringify({ sub: legacyUid, email: 'legacy@example.com', iat: 1, exp: Math.floor((now + 86400000) / 1000) })).toString('base64url');
  const legacyTok = lhead + '.' + lbody + '.' + nodeCrypto.createHmac('sha256', SECRET).update(lhead + '.' + lbody).digest('base64url'); // 旧版签发：没有 ver 声明
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, legacyTok)).status, 200);                  // 旧令牌继续有效
  assert.strictEqual((await api('/auth/login', { email: 'legacy@example.com', password: PW })).status, 401);   // 还没设密码，不能用密码登录
  c = await reqCode('legacy@example.com');
  r = await api('/auth/verify', { email: 'legacy@example.com', code: c });                                     // 验证码登录照旧
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.hasPassword, false);
  assert.strictEqual(verifyToken(r.json.token, SECRET, now).uid, legacyUid);
  c = await reqCode('legacy@example.com');
  r = await api('/auth/verify', { email: 'legacy@example.com', code: c, password: 'first password 123' });     // 设置密码：uid 不变，数据保留
  assert.strictEqual(r.status, 200);
  assert.strictEqual(verifyToken(r.json.token, SECRET, now).uid, legacyUid);
  assert.strictEqual((await api('/sync', { since: 0, changes: [] }, legacyTok)).status, 401);                  // 设置密码后旧令牌失效
  assert.strictEqual((await api('/auth/login', { email: 'legacy@example.com', password: 'first password 123' })).status, 200);

  // 未配置 JWT_SECRET 时 login 同样返回 503
  assert.strictEqual((await handleApi({ path: '/auth/login', body: { email: 'x@y.com', password: PW } }, { store, mailer, jwtSecret: '', now })).status, 503);

  console.log('all auth tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
