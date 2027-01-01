# 代码地图（给 Jerry 自己看的）

这个 demo 是你的作品集材料，不是客户项目。客户问起来，诚实说是 demo /
portfolio project，重点讲你解决了哪些真实集成问题。下面是文件地图 +
必须能讲清的 5 个概念 + 常见客户问题答题要点。

## 文件地图

| 文件 | 干什么 |
|---|---|
| `src/server.js` | 入口：读配置、开数据库、种种子商品、监听端口。就十几行。 |
| `src/config.js` | 所有配置集中一处，都有 demo 默认值，环境变量可覆盖。 |
| `src/db.js` | SQLite 建表：products、orders、processed_events（幂等账本）、sync_log（同步日志）、crm_received（模拟 CRM 收件箱）。用 Node 内置 `node:sqlite`，零原生依赖。 |
| `src/auth.js` | 手写 HS256 JWT：签名、验签、过期检查 + `requireAdmin` 中间件。手写是为了让你看清原理，生产用 jsonwebtoken 库也可以。 |
| `src/orders.js` | 订单状态机 + 建单逻辑。价格从数据库取，不信客户端传的价格。 |
| `src/webhook.js` | 支付 webhook：验签（原始 body、时间戳容差、恒定时间比较）+ 幂等处理 + 状态推进。 |
| `src/notify.js` | 客户邮件 outbox：支付成功后把确认邮件写入 notifications 表排队（demo 不真发），避免在 webhook 里同步发邮件拖慢响应导致重复投递。 |
| `RESEARCH_NOTES.md` | 三个参考方向的调研笔记：Upwork 真实需求、webhook 常见坑、GitHub 热门项目模式，及每条如何映射到代码。客户问「为什么这样做」就按这个讲。 |
| `src/crm.js` | 出站 CRM 同步（签名、重试退避、写 sync_log）+ 模拟 CRM 接收端（验签、按 eventId 去重）。 |
| `src/app.js` | Express 路由组装。注意 webhook 路由在 JSON 解析器**之前**注册，用 `express.raw()` 拿原始字节。 |
| `public/admin.html` | 管理页：登录、建单、模拟支付 webhook、重放同一事件看幂等、改状态、看同步日志。 |
| `tests/` | node:test 测试：api.test.js（全流程）、units.test.js（验签/状态机/JWT）、crm.test.js（重试/去重）。 |

## 必须能讲清的 5 个概念

### 1. 路由与中间件
Express 里请求按注册顺序过中间件。关键点：webhook 路由必须在
`express.json()` 之前用 `express.raw()`，因为验签要用发送方签的原始字节，
JSON 解析再序列化后空白/字段顺序可能变，签名就对不上了。`requireAdmin`
是中间件：没带合法 Bearer token 直接 401，不进业务逻辑。

### 2. Webhook 验签
支付方用共享密钥对 `时间戳.原始body` 做 HMAC-SHA256，放在
`Stripe-Signature: t=...,v1=...` 头里。服务器用同一密钥重算一遍比对：
对不上就是伪造的。三个细节：原始 body、时间戳容差（防重放攻击，旧签名
直接拒）、恒定时间比较 `timingSafeEqual`（防时序攻击，不能用 `===`）。

### 3. 幂等
支付方超时会重试，同一个事件**一定会**重复到达。处理办法：每个事件有
唯一 ID，处理前先查 `processed_events` 账本，有记录就直接回 200 说
"收到过了"，不重复改状态、不重复发货。记录和状态变更在同一个事务里，
不会出现"记了账没改状态"或反过来。

### 4. 订单状态机
合法流转写在一张表里：pending→paid→shipped→completed，外加 cancelled、refunded。支付失败（payment.failed）不取消订单，客户可换卡重试；退款事件乱序到达（比支付事件先到）会被记录并忽略，不会把状态搞乱；不认识的事件类型直接回 200 忽略，避免支付方无限重试。
表里没有的流转（比如没付款就发货、已完成再取消）一律 409 拒绝。好处是
API、webhook、管理页共用同一套规则，不会出现某个入口绕过检查。

### 5. 重试与同步日志
推 CRM 失败不能丢事件：签名 + 唯一 eventId，失败按 100/300/900ms 退避
重试，每次结果写 sync_log（状态、尝试次数、最后错误），管理员能查。
接收端按 eventId 去重，所以重试是安全的，不会重复入库。webhook 触发的
同步是异步的，CRM 再慢也不能让支付方等到超时重试。

## 客户可能问的问题（答题要点）

- **"这是给客户做的项目吗？"** 不是，是我为演示电商集成模式做的 demo：
  支付和 CRM 是沙盒模拟，但验签、幂等、状态机、重试都是按生产方式写的。
  （诚实说，这正是加分项。）
- **"真接 Stripe 要改什么？"** 换真实 webhook secret、按 Stripe 事件类型
  做映射、处理退款/争议等更多事件类型；验签和幂等管线不用重写。
- **"为什么用 SQLite？"** 单机小店够用且零运维；要多实例扩展时把
  db 层换 PostgreSQL/MySQL，业务逻辑不动。
- **"CRM 挂了订单会丢吗？"** 不会：重试 + sync_log 记录失败事件，
  可以事后重推；接收端去重保证重推不重复。
- **"重复 webhook 会重复发货吗？"** 不会，事件 ID 账本挡住，演示页的
  "Replay same webhook" 可以现场给客户看。
- **"价格会不会被篡改？"** 建单时价格只从数据库读，客户端传的价格
  一律忽略。
- **"鉴权怎么做？"** 管理接口 JWT（HS256、1 小时过期）；生产环境密码
  要哈希存储、密钥走环境变量，这里 demo 用的是默认值并在 README 注明。
- **"量大了怎么办？"** 同步重试现在是进程内 + 持久日志；量大时把投递
  换成队列（如 BullMQ），事件格式和去重设计不变。

## 自己过一遍的顺序

先 `npm test` 看测试名，理解每条在保证什么；再开管理页走一遍
README 的 Demo walkthrough；最后按 webhook.js → orders.js → crm.js
的顺序读代码，边读边对照上面 5 个概念，能用自己的话复述即可。


## 新增功能（调研后补的，每件都有出处）

- **订单搜索/筛选 + CSV 导出**：Upwork 上店铺→CRM/会计的单子常要
  CSV 导出和后台看板。`GET /api/orders?status=&q=` 筛选，
  `GET /api/orders/export.csv` 导出，CSV 按 RFC 4180 转义（客户名带逗号
  不会串列）。
- **payment.failed / payment.refunded**：真实 Stripe 单子明确要求
  成功/失败/取消/退款状态处理，之前只有 succeeded，已补齐。
- **邮件 outbox**：支付成功排队确认邮件（src/notify.js），不在 webhook
  里同步发——慢邮件服务拖住响应是重复投递的经典成因。

## 回答「为什么这样设计」（三个参考方向）

1. **Upwork 真实需求**：同类服务单（$70–650）反复出现同一组词——
   验签、幂等、状态同步、重试、日志看板、CSV 导出。demo 的功能清单
   就是照这个需求面做的，细节和链接在 RESEARCH_NOTES.md。
2. **常见坑**：express.json() 先解析导致验签失败、重复事件处理两次、
   handler 太慢被支付方超时重试、事件乱序、不认识的事件类型抛 500
   导致无限重试。每个坑在代码注释里都写了为什么这样防。
3. **GitHub 热门项目模式**：stripe-samples 的原始 body 验签、
   Svix 的签名+稳定 eventId+退避重试+投递日志、Medusa 的订单 API+
   管理后台形态、BullMQ 是量大时的队列升级路径。demo 是把这些模式
   缩小到单机可演示的版本，不是照抄代码。


## 扩展调研新增（2026-12-26）

来源扩到 Reddit 社区吐槽、Stripe/Shopify 官方开发文档、WooCommerce
生产行为、ERP/CRM 同步运维文章（见 RESEARCH_NOTES.md 扩展章节）。
新增可讲点：

- **死信 + 重放**：CRM 同步失败不是写个日志就完，payload 存进
  sync_log，`?status=failed` 列死信，管理页 Replay 按钮用原 eventId
  重发，接收端去重，所以重放不会造重复记录；已成功的拒绝重放。
- **对账报告** `/api/reconciliation`：webhook 会永久丢失（Shopify
  重试 8 次后可能删订阅、Woo 不重试还自动禁用），官方都说不能只靠
  webhook。对账列出「已付款但没同步到 CRM」的订单和死信清单。
- **部分退款**：`amount_refunded` 是累计值不是增量，`refunded` 字段
  全额退完才变 true。demo 用累计最大值 + partially_refunded 状态，
  部分退后全额退不会重复扣账。
- **test/live 守卫**：事件 livemode 与部署模式不一致直接 400 拒绝，
  防止测试支付把真实订单标成已付款。
- **/api/status 与 /health**：health 查数据库真活着；status 给订单
  状态分布、死信数、已处理事件数，运营一眼能看。
