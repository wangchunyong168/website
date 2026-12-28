'use strict';
// node backend/test.js —— 用内存存储验证同步逻辑与入口的 HTTP 处理（不需要云资源）
const assert = require('assert');
const { handleSync, sanitize } = require('./sync');
const { createMemoryStore } = require('./store-memory');

const uid = 'a'.repeat(32);
const key = (secret) => uid + '.' + secret;
const SECRET = 'S'.repeat(43);
const task = (id, over) => Object.assign({ id, type: 'task', title: 'T ' + id, q: 2, role: '', week: '2026-12-28', date: '', done: false, rock: false, updatedAt: 1000 }, over);

(async () => {
  const store = createMemoryStore();
  const now = 2_000_000;
  const call = (bearer, body, opts) => handleSync(store, { bearer, invite: '', body }, Object.assign({ now }, opts));

  // 首次请求创建账号并写入
  let r = await call(key(SECRET), { since: 0, changes: [task('t1')] });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json.items.map((i) => i.id), ['t1']);

  // 错误密钥被拒
  r = await call(key('X'.repeat(43)), { since: 0, changes: [] });
  assert.strictEqual(r.status, 401);
  r = await call('garbage', {});
  assert.strictEqual(r.status, 401);

  // 另一设备：用同一密钥拉取到数据，LWW：旧版本不覆盖新版本
  await call(key(SECRET), { since: 0, changes: [task('t1', { title: 'newer', updatedAt: 3000 })] });
  await call(key(SECRET), { since: 0, changes: [task('t1', { title: 'stale', updatedAt: 2000 })] });
  r = await call(key(SECRET), { since: 0, changes: [] });
  assert.strictEqual(r.json.items.find((i) => i.id === 't1').title, 'newer');

  // 增量：since 之后才返回
  r = await call(key(SECRET), { since: now + 1, changes: [] });
  assert.strictEqual(r.json.items.length, 0);

  // 墓碑可同步
  await call(key(SECRET), { since: 0, changes: [{ id: 't1', type: 'task', deleted: true, updatedAt: 4000 }] });
  r = await call(key(SECRET), { since: 0, changes: [] });
  assert.strictEqual(r.json.items.find((i) => i.id === 't1').deleted, true);

  // 非法条目被丢弃，未知字段被剔除
  assert.strictEqual(sanitize({ id: '../x', type: 'task', updatedAt: 1 }, now), null);
  assert.strictEqual(sanitize(task('t2', { q: 9 }), now), null);
  assert.strictEqual(sanitize(task('t2', { updatedAt: now + 10 * 86400000 }), now), null);
  assert.strictEqual(sanitize(task('t2', { evil: '<script>' }), now).evil, undefined);
  assert.strictEqual(sanitize(task('t2', { title: 'x'.repeat(500) }), now).title.length, 200);

  // 超量 changes
  r = await call(key(SECRET), { since: 0, changes: Array.from({ length: 101 }, (_, i) => task('b' + i)) });
  assert.strictEqual(r.status, 413);

  // 用户之间隔离
  const other = 'b'.repeat(32) + '.' + 'O'.repeat(43);
  r = await call(other, { since: 0, changes: [] });
  assert.strictEqual(r.json.items.length, 0);

  // 邀请码：新账号需要，老账号不需要
  const inv = 'c'.repeat(32) + '.' + 'I'.repeat(43);
  r = await handleSync(store, { bearer: inv, invite: 'nope', body: {} }, { now, inviteCode: 'letmein' });
  assert.strictEqual(r.status, 403);
  r = await handleSync(store, { bearer: inv, invite: 'letmein', body: {} }, { now, inviteCode: 'letmein' });
  assert.strictEqual(r.status, 200);
  r = await handleSync(store, { bearer: inv, invite: '', body: {} }, { now, inviteCode: 'letmein' });
  assert.strictEqual(r.status, 200);

  // FC 入口：CORS 预检、路径与 Origin 校验、base64 body
  const { handler } = require('./index');
  const ev = (o) => JSON.stringify(o);
  let res = await handler(ev({ requestContext: { http: { method: 'OPTIONS' } }, headers: {} }), {});
  assert.strictEqual(res.statusCode, 204);
  res = await handler(ev({ requestContext: { http: { method: 'POST' } }, rawPath: '/nope', headers: {} }), {});
  assert.strictEqual(res.statusCode, 404);
  res = await handler(ev({ requestContext: { http: { method: 'POST' } }, rawPath: '/sync', headers: { Origin: 'https://evil.example' }, body: '{}' }), {});
  assert.strictEqual(res.statusCode, 403);
  res = await handler(ev({ requestContext: { http: { method: 'POST' } }, rawPath: '/sync', headers: { Origin: 'https://wangchunyong.tech' }, body: '{bad' }), {});
  assert.strictEqual(res.statusCode, 400);

  console.log('all backend tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
