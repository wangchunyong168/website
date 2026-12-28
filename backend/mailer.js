'use strict';
// 发信：生产用 SMTP（阿里云邮件推送 DirectMail），开发用控制台输出。
// 都没配置时返回 null —— 登录接口会返回 503，而不是把验证码写进日志。
function createMailer(env) {
  if (env.SMTP_HOST) {
    const port = Number(env.SMTP_PORT || 465);
    const transport = require('nodemailer').createTransport({
      host: env.SMTP_HOST, port, secure: port === 465, auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    });
    return {
      async sendCode(to, code) {
        await transport.sendMail({
          from: env.MAIL_FROM || env.SMTP_USER, to,
          subject: '四代日历登录验证码：' + code,
          text: '你的验证码是 ' + code + '，10 分钟内有效。\n如果不是你本人操作，请忽略这封邮件。',
        });
      },
    };
  }
  if (env.DEV_MAIL === '1') {
    return { async sendCode(to, code) { console.log('[dev mail] ' + to + ' 验证码: ' + code); } };
  }
  return null;
}

module.exports = { createMailer };
