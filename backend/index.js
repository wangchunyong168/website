'use strict';
// 函数计算 3.0 入口（Node.js 20，HTTP 触发器）。路由：POST /sync、/auth/request、/auth/verify、/auth/login
// 环境变量：
//   OTS_ENDPOINT, OTS_INSTANCE, OTS_TABLE
//   ALLOWED_ORIGIN  默认 https://wangchunyong.tech
//   JWT_SECRET      邮箱登录必填：至少 32 字符的随机串
//   SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/MAIL_FROM  发验证码邮件（阿里云邮件推送）
//   INVITE_CODE     可选：仅对旧的「同步密钥」模式生效
const { handleApi } = require('./api');
const { createMailer } = require('./mailer');

const MAX_BODY = 256 * 1024;
const CLIENT_TTL_MS = 20 * 60 * 1000; // 临时凭证有效期通常 ≥ 1 小时；保守地每 20 分钟重建客户端
let cached = null;
let mailer;

function getStore(context) {
  if (cached && Date.now() < cached.exp) return cached.store;
  const TableStore = require('tablestore');
  const { createOtsStore } = require('./store-ots');
  const c = context && context.credentials; // 函数角色的临时凭证，无需把 AccessKey 写进代码
  if (!c || !c.accessKeyId) throw new Error('context.credentials 为空：函数没有绑定角色（检查 role 配置）');
  if (!process.env.OTS_ENDPOINT || !process.env.OTS_INSTANCE) throw new Error('环境变量 OTS_ENDPOINT / OTS_INSTANCE 未设置');
  const client = new TableStore.Client({
    accessKeyId: c.accessKeyId, secretAccessKey: c.accessKeySecret, stsToken: c.securityToken,
    endpoint: process.env.OTS_ENDPOINT, instancename: process.env.OTS_INSTANCE, maxRetries: 3,
  });
  cached = { store: createOtsStore({ client, tableName: process.env.OTS_TABLE || 'g4cal' }), exp: Date.now() + CLIENT_TTL_MS };
  return cached.store;
}

function respond(status, json, origin) {
  return {
    statusCode: status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Invite-Code',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
      'Cache-Control': 'no-store',
    },
    body: json === undefined ? '' : JSON.stringify(json),
  };
}

exports.handler = async (event, context) => {
  const origin = process.env.ALLOWED_ORIGIN || 'https://wangchunyong.tech';
  try {
    const req = JSON.parse(Buffer.isBuffer(event) ? event.toString() : typeof event === 'string' ? event : JSON.stringify(event));
    const method = (req.requestContext && req.requestContext.http && req.requestContext.http.method) || req.httpMethod || 'POST';
    const path = req.rawPath || req.path || '/sync';
    const headers = Object.fromEntries(Object.entries(req.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));

    if (method === 'OPTIONS') return respond(204, undefined, origin);
    if (method !== 'POST' || !/\/(sync|auth\/request|auth\/verify|auth\/login)\/?$/.test(path)) return respond(404, { error: 'not found' }, origin);

    // 浏览器请求必须来自本站（CORS 之外的第二道防线；非浏览器客户端仍需有效凭证）
    if (headers.origin && headers.origin !== origin) return respond(403, { error: 'origin not allowed' }, origin);

    let raw = req.body || '';
    if (req.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
    if (raw.length > MAX_BODY) return respond(413, { error: 'body too large' }, origin);
    let body;
    try { body = JSON.parse(raw || '{}'); } catch (e) { return respond(400, { error: 'bad json' }, origin); }

    if (mailer === undefined) mailer = createMailer(process.env);
    const r = await handleApi(
      { path, bearer: (headers.authorization || '').replace(/^Bearer\s+/i, ''), invite: headers['x-invite-code'] || '', body },
      { store: getStore(context), mailer, jwtSecret: process.env.JWT_SECRET || '', inviteCode: process.env.INVITE_CODE || '' });
    return r ? respond(r.status, r.json, origin) : respond(404, { error: 'not found' }, origin);
  } catch (e) {
    console.error(e);
    // 排查问题时临时设置环境变量 DEBUG_ERRORS=1，会在响应里带上错误摘要（不含堆栈）；排查完请删除该变量
    const detail = process.env.DEBUG_ERRORS === '1' ? String((e && (e.code || e.name)) || 'Error') + ': ' + String((e && e.message) || e).slice(0, 300) : undefined;
    return respond(500, { error: 'internal error', detail }, origin);
  }
};
