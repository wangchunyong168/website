'use strict';
// 路由层：FC 入口与本地服务共用。输入已解析的请求，返回 {status, json}；路径不匹配返回 null。
const { handleSync } = require('./sync');
const { requestCode, verifyCode, login } = require('./auth');

async function handleApi({ path, bearer, invite, body }, { store, mailer, jwtSecret, inviteCode = '', now = Date.now() }) {
  const route = (/\/(sync|auth\/request|auth\/verify|auth\/login)\/?$/.exec(path) || [])[1];
  if (!route) return null;

  if (route === 'sync') return handleSync(store, { bearer, invite, body }, { inviteCode, jwtSecret, now });

  if (!jwtSecret) return { status: 503, json: { error: 'auth not configured' } };
  if (route === 'auth/request') {
    if (!mailer) return { status: 503, json: { error: 'mail not configured' } };
    return requestCode(store, mailer, body || {}, { secret: jwtSecret, now });
  }
  if (route === 'auth/login') return login(store, body || {}, { secret: jwtSecret, now });
  return verifyCode(store, body || {}, { secret: jwtSecret, now });
}

module.exports = { handleApi };
