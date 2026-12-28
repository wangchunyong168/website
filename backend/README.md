# 四代日历同步后端

阿里云 **函数计算 FC**（HTTP 触发）+ **表格存储 Tablestore**。前端不配后端也能用（数据存在浏览器），部署后可多设备同步。

```
浏览器 ──(HTTPS, Bearer 同步密钥)──> FC 函数 ──(函数角色的临时凭证)──> Tablestore
```

## 为什么选 Tablestore

| 方案 | 结论 |
| --- | --- |
| **Tablestore（采用）** | Serverless、按量计费、无最低消费；个人规划数据量极小，成本接近 0。主键 + 范围扫描正好对应"某用户的全部条目" |
| 云数据库 MongoDB | 文档模型更顺手，但实例有最低月费，对这个量级不划算（Serverless 版可考虑） |
| Redis / Tair | 以缓存为主，持久化与成本都不适合当主存储 |

## 数据模型

一张表 `g4cal`，主键 `uid`（分区键）+ `sk`：

| sk | 含义 | 属性列 |
| --- | --- | --- |
| `#meta` | 账号行 | `hash` = sha256(secret) |
| `i#<id>` | 任务 / 角色 / 周笔记 | `data`(JSON)、`upd`(客户端 updatedAt)、`srv`(服务端写入时间，同步游标) |

- 写入用 Tablestore **行条件**（`upd` 小于新值才覆盖），多设备并发时 last-write-wins 在服务端原子完成。
- 删除是"墓碑"（`deleted:true`），否则其他设备无法得知该条目已被删除。
- 同步协议：`POST /sync {since, changes[≤100]}` → `{items, cursor}`；客户端把 `cursor` 存下作为下次的 `since`。

## 鉴权

支持两种方式，请求头都是 `Authorization: Bearer <凭证>`：

1. **邮箱验证码登录（推荐）**：`POST /auth/request {email}` 发 6 位验证码 → `POST /auth/verify {email, code}` 换取 30 天有效的 JWT（HS256）。
   首次验证通过自动注册。无密码，所以没有"忘记密码"流程。
2. **同步密钥（无账号模式）**：设备生成 `uid.secret`，服务端只保存 `sha256(secret)`。密钥丢失无法找回。

邮箱登录的存储：同一张表里，`pk=auth#email#<邮箱>` → `{uid}`（邮箱到用户的映射），`pk=auth#code#<邮箱>` → 验证码哈希与发送限流状态。
业务数据的 `uid` 就是登录得到的用户 ID，所以同步逻辑与鉴权方式无关。

### 邮箱登录的防护

- 验证码 6 位、10 分钟有效、一次性；服务端只存 `HMAC(JWT_SECRET, 邮箱+验证码)`。
- 每个验证码最多试 5 次（先计数再比对）；同一邮箱 60 秒内只能发 1 次，每天最多 10 次，避免被用来轰炸他人邮箱。
- 令牌头部固定为 HS256，不读取令牌里声明的算法（防 `alg=none` / 算法混淆）。
- 未配置 `JWT_SECRET` 或发信方式时，登录接口返回 503；**不会**把验证码写进日志。

### 已知局限

- 限流是按邮箱，不是按 IP：攻击者可以对大量不同邮箱各发一封。上线前建议在函数计算前加 API 网关 / WAF 做 IP 限流。
- JWT 无状态，签发后无法单独吊销，只能等过期或更换 `JWT_SECRET`（会让所有人重新登录）。
- 令牌存在浏览器 localStorage，页面一旦有 XSS 就会泄露；前端已对所有用户内容做了转义，不要往页面里引入不可信脚本。
- 退出登录会清除本机数据，避免共用电脑时数据串到下一个账号。

端点是公网可达的，另有这些防护：CORS 与 `Origin` 限制为本站、请求体 256KB / 单次 100 条上限、字段白名单校验，
以及可选的 `INVITE_CODE`（仅对旧的同步密钥模式生效）。

## 邮件发送（阿里云邮件推送 DirectMail）

1. 开通 **邮件推送**，在「发信域名」里添加**子域名**（如 `mail.wangchunyong.tech`，官方建议用子域名，且已用于企业邮箱的域名不能再用于邮件推送），
   按控制台「配置」页给出的记录值，在域名 DNS 添加 **所有权验证、SPF、MX、DKIM、DMARC** 等记录，点「验证」直到通过。
   没配 SPF/DKIM 的邮件基本会进垃圾箱。DKIM 记录值的获取方式以控制台当前页面为准（旧文档提到需要提交工单申请）。
2. 「发信地址」里创建一个发信地址（如 `no-reply@mail.wangchunyong.tech`，类型选「触发邮件」，验证码属于触发式邮件），点「设置 SMTP 密码」。
   **费用**：官方文档写的免费额度是每个主账号共 2000 封、每天最多 200 封（以控制台显示为准）；用完后按量付费或买资源包，单价见官方定价页。
   邮件按"每个收件地址"计费，只要被系统接收就计费。
3. 把下面的值写进函数的环境变量（`s.yaml` 里有对应项）：
   `SMTP_HOST=smtpdm.aliyun.com`（国际站点或其他地域的地址以控制台为准）、`SMTP_PORT=465`、
   `SMTP_USER=<发信地址>`、`SMTP_PASS=<SMTP 密码>`、`MAIL_FROM=<发信地址>`。
4. 生成 `JWT_SECRET`：`node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`，**不要提交到仓库**。

SMTP 密码和 `JWT_SECRET` 建议存在函数计算的环境变量或 KMS 凭据管家里，不要写进 `s.yaml` 后提交。

## 本地联调

```powershell
# 终端 1（沿用 OTS_* 环境变量；验证码会直接打印在这个终端里，不会真的发邮件）
node local-ots.js serve
# 终端 2：项目根目录
python -m http.server 8090
```

`js/calendar-config.js` 临时填 `http://localhost:8766`，打开 `http://localhost:8090/calendar.html`，
点右上角「登录 / 同步」→ 输入邮箱 → 在终端 1 里找 `[dev mail]` 开头的那行，里面是验证码。测完记得把配置改回空字符串。


## 部署步骤

1. **开通 Tablestore**，创建实例（记下实例名与公网/VPC 访问地址）。
2. **建表** `g4cal`：主键 `uid`(String)、`sk`(String)；TTL 设为 -1（永不过期），最大版本数 1。
3. **RAM 角色**：创建函数角色（信任服务选「函数计算」），授权下面的自定义策略（把 `<INSTANCE>` 换成实例名）：
   ```json
   {
     "Version": "1",
     "Statement": [{
       "Effect": "Allow",
       "Action": ["ots:GetRow", "ots:PutRow", "ots:GetRange"],
       "Resource": "acs:ots:*:*:instance/<INSTANCE>/table/g4cal"
     }]
   }
   ```
4. **部署函数**：
   ```bash
   cd backend
   npm install --omit=dev
   npm test                      # 本地用内存存储跑一遍同步逻辑，不需要云资源
   # 编辑 s.yaml：填好 ACCOUNT_ID / ROLE_NAME / OTS_ENDPOINT / OTS_INSTANCE，建议设置 INVITE_CODE
   npm i -g @serverless-devs/s
   s config add                  # 配置阿里云 AccessKey（用只有 FC 部署权限的 RAM 子账号）
   s deploy
   ```
   也可以在 FC 控制台手动创建函数（Node.js 20，处理程序 `index.handler`），上传 `backend` 目录（含 `node_modules`）并配置同样的环境变量与 HTTP 触发器（认证方式「无需认证」，方法 POST/OPTIONS）。
5. **验证**（把 URL 换成触发器地址）：
   ```bash
   KEY=$(node -e "const c=require('crypto');console.log(c.randomBytes(16).toString('hex')+'.'+c.randomBytes(32).toString('base64url'))")
   curl -X POST "$URL/sync" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{"since":0,"changes":[]}'
   # 期望 {"items":[],"cursor":...}；Tablestore 控制台应出现一行 sk=#meta
   ```
6. **接入前端**：把触发器地址填入 `js/calendar-config.js` 的 `window.G4CAL_API`，提交并推送。
   页面右上角点「启用云同步」→ 生成密钥（有邀请码则一并填写）。

## 注意

- `store-ots.js` 依据 Tablestore Node SDK 文档编写，**尚未在真实实例上跑过**，部署后请先做第 5 步的冒烟测试；
  逻辑层（`sync.js`）有 `npm test` 覆盖。
- 默认地域 `cn-hangzhou`；主要用户在日本时可选 `ap-northeast-1`（东京），Tablestore 与 FC 须同地域。
- 费用：FC 与 Tablestore 都有免费额度，个人使用通常不会超出；仍建议在阿里云开启费用预警。
