'use strict';
// 本地连接真实 Tablestore：
//   node local-ots.js smoke    冒烟测试（用随机 uid，结束后清理自己写入的行）
//   node local-ots.js serve    在 http://localhost:8766 起一个同步服务，供本地前端联调
// 需要环境变量：OTS_ACCESS_KEY_ID, OTS_ACCESS_KEY_SECRET, OTS_ENDPOINT, OTS_INSTANCE, 可选 OTS_TABLE(默认 g4cal)
// 凭证只从环境变量读取，不要写进文件。
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const TableStore = require('tablestore');
const { createOtsStore } = require('./store-ots');
const { handleSync } = require('./sync');

const need = ['OTS_ACCESS_KEY_ID', 'OTS_ACCESS_KEY_SECRET', 'OTS_ENDPOINT', 'OTS_INSTANCE'];
const missing = need.filter((k) => !process.env[k]);
if (missing.length) { console.error('缺少环境变量：' + missing.join(', ')); process.exit(1); }

const tableName = process.env.OTS_TABLE || 'g4cal';
const client = new TableStore.Client({
  accessKeyId: process.env.OTS_ACCESS_KEY_ID, secretAccessKey: process.env.OTS_ACCESS_KEY_SECRET,
  endpoint: process.env.OTS_ENDPOINT, instancename: process.env.OTS_INSTANCE, maxRetries: 0,
});
const store = createOtsStore({ client, tableName });

const task = (id, over) => Object.assign({ id, type: 'task', title: 'T ' + id, q: 2, role: '', week: '2026-12-28', date: '', done: false, rock: false, updatedAt: Date.now() }, over);

// 先单独探测连通性并带超时，避免 SDK 重试时无提示地挂起
async function probe() {
  console.log('连接 ' + process.env.OTS_ENDPOINT + '（实例 ' + process.env.OTS_INSTANCE + '，表 ' + tableName + '）…');
  const timer = new Promise((_, rej) => setTimeout(() => rej(new Error(
    '15 秒内没有响应：请检查 endpoint 是否为「公网访问地址」（不是 VPC 地址）、实例名与地域是否对应、网络/代理是否拦截 *.ots.aliyuncs.com')), 15000));
  await Promise.race([client.getRow({ tableName, primaryKey: [{ uid: 'probe' }, { sk: '#meta' }], maxVersions: 1 }), timer]);
  console.log('  ok  连接与鉴权正常，表存在\n');
}

async function smoke() {
  await probe();
  const uid = crypto.randomBytes(16).toString('hex');
  const key = uid + '.' + crypto.randomBytes(32).toString('base64url');
  const call = (bearer, body) => handleSync(store, { bearer, invite: '', body });
  const step = (m) => console.log('  ok  ' + m);
  const cleanup = ['#meta', 'i#t1', 'i#t2'];
  const cleanupKV = [];
  try {
    let r = await call(key, { since: 0, changes: [task('t1', { updatedAt: 1000 })] });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.json.items.length, 1); step('首次请求：创建账号并写入');

    r = await call(uid + '.' + 'X'.repeat(43), { since: 0, changes: [] });
    assert.strictEqual(r.status, 401); step('错误密钥返回 401');

    await call(key, { since: 0, changes: [task('t1', { title: 'newer', updatedAt: 3000 })] });
    await call(key, { since: 0, changes: [task('t1', { title: 'stale', updatedAt: 2000 })] });
    r = await call(key, { since: 0, changes: [] });
    assert.strictEqual(r.json.items.find((i) => i.id === 't1').title, 'newer'); step('旧版本不覆盖新版本（行条件）');

    await call(key, { since: 0, changes: [task('t2')] });
    r = await call(key, { since: Date.now() + 60000, changes: [] });
    assert.strictEqual(r.json.items.length, 0); step('since 过滤生效');

    await call(key, { since: 0, changes: [{ id: 't1', type: 'task', deleted: true, updatedAt: 4000 }] });
    r = await call(key, { since: 0, changes: [] });
    assert.strictEqual(r.json.items.find((i) => i.id === 't1').deleted, true); step('墓碑同步');
    // 登录用的 KV 行：读写、不存在时创建的原子性
    const kvPk = 'auth#smoke#' + uid;
    cleanupKV.push(kvPk);
    assert.strictEqual(await store.getKV(kvPk, '#'), null);
    assert.strictEqual(await store.putKVIfAbsent(kvPk, '#', { n: 1 }), true);
    assert.strictEqual(await store.putKVIfAbsent(kvPk, '#', { n: 2 }), false);
    assert.deepStrictEqual(await store.getKV(kvPk, '#'), { n: 1 });
    await store.putKV(kvPk, '#', { n: 3 });
    assert.deepStrictEqual(await store.getKV(kvPk, '#'), { n: 3 }); step('登录用 KV：读写与「不存在才创建」');
    console.log('\nTablestore 冒烟测试全部通过');
  } finally {
    for (const sk of cleanup) {
      try {
        await client.deleteRow({ tableName, condition: new TableStore.Condition(TableStore.RowExistenceExpectation.IGNORE, null), primaryKey: [{ uid }, { sk }] });
      } catch (e) { console.warn('清理失败（可手动删除 uid=' + uid + '）：' + e.message); break; }
    }
    for (const pk of cleanupKV) {
      try {
        await client.deleteRow({ tableName, condition: new TableStore.Condition(TableStore.RowExistenceExpectation.IGNORE, null), primaryKey: [{ uid: pk }, { sk: '#' }] });
      } catch (e) { console.warn('清理失败（可手动删除 uid=' + pk + '）：' + e.message); }
    }
  }
}

function serve() {
  const { handleApi } = require('./api');
  const { createMailer } = require('./mailer');
  const origin = process.env.ALLOWED_ORIGIN || '*';
  // 本地默认用控制台发信：验证码会打印在这个终端里，不会真的发邮件
  const env = Object.assign({ DEV_MAIL: '1' }, process.env);
  const mailer = createMailer(env);
  const jwtSecret = process.env.JWT_SECRET || 'local-dev-secret-change-me-0123456789abcdef';
  if (!process.env.JWT_SECRET) console.warn('提示：未设置 JWT_SECRET，使用本地开发默认值（仅限本地）');
  http.createServer((req, res) => {
    const cors = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Invite-Code', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 256 * 1024) req.destroy(); });
    req.on('end', async () => {
      try {
        const r = await handleApi(
          { path: req.url.split('?')[0], bearer: (req.headers.authorization || '').replace(/^Bearer\s+/i, ''), invite: req.headers['x-invite-code'] || '', body: JSON.parse(b || '{}') },
          { store, mailer, jwtSecret, inviteCode: process.env.INVITE_CODE || '' });
        res.writeHead(r ? r.status : 404, Object.assign({ 'Content-Type': 'application/json' }, cors));
        res.end(JSON.stringify(r ? r.json : { error: 'not found' }));
      } catch (e) { console.error(e); res.writeHead(500, cors); res.end('{"error":"internal error"}'); }
    });
  }).listen(8766, '127.0.0.1', () => console.log('同步服务（真实 Tablestore）: http://localhost:8766'));
}

const mode = process.argv[2];
if (mode === 'smoke') smoke().catch((e) => { console.error('\n失败：', e.message || e); process.exit(1); });
else if (mode === 'serve') serve();
else { console.error('用法: node local-ots.js smoke|serve'); process.exit(1); }
