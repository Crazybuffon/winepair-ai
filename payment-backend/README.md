# 酒搭子 WinePair AI — Alipay AI Pay 后端

零依赖 Node.js（≥18）。接口：`alipay.trade.page.pay`（下单跳收银台）、
`alipay.trade.query`（查单）、`alipay.trade.refund`（退款）、
`alipay.trade.fastpay.refund.query`（退款查询）、`alipay.trade.close`（关单）、
异步通知验签。签名 RSA2（RSA-SHA256）。

## 当前状态（2026-11-30 实测）

- ✅ 后端已实现并通过全部自测（`node test/selftest.mjs`，13 项全过）。
- ✅ **沙箱端到端验证通过**：服务端生成的下单表单 POST 到沙箱网关，
  网关接受签名（无 `invalid-signature`），跳链到达沙箱收银台
  `excashier-sandbox.dl.alipaydev.com/standard/auth.htm`，HTTP 200，约 62 KB，
  含密码输入框。——“能走到支付宝收银台”已在沙箱证明。
- ✅ 2026-11-30 14:40 按官方 Skill（alipay-aipay 2.0.2）复核：集成契约逐项核对，
  补齐关单与退款查询接口、退款 `out_request_no` 与 `fund_change` 处理、通知卖家
  归属校验与 `notify_id` 幂等、回跳无上下文返回 200 中性页；Skill 沙箱模块复核
  `SANDBOX_CONFIG_READY`。关单/退款查询的 10000 成功路径须先在浏览器用沙箱买家
  账号登录收银台完成一笔沙箱付款（Skill 步骤 6），目前仅验证链路与结构化错误返回。
- ⏳ 生产收款未接通：需作者本人在 aipay.alipay.com 完成 Vibe Pay 签约，
  拿到生产 APP_ID / 应用私钥 / 支付宝公钥后注入环境变量（见下）。
- ⚠️ 密钥只放环境变量或 `.alipay-sandbox.json`（0600），**绝不写进代码、前端或公开仓库**。

## 签名实测教训（关键，别改错）

官方 Node SDK（`alipay-sdk` 4.14.0）的待签名字符串**包含 `sign_type=RSA2` 和
`alipay_sdk=alipay-sdk-nodejs-4.0.0`**，只排除 `sign`。本服务最初按“排除 sign 和
sign_type”的常见写法签名，被沙箱网关报 `invalid-signature`；对照 SDK 源码
（`src/util.ts` 的 `sign()`、`src/alipay.ts` 的 `#pageExec`）修正后通过，
并用 SDK 生成的签名反向验证确认。`format` 参数 SDK 不发，本服务也不发。
异步通知验签按 SDK 的 `checkNotifySign` 双轨：先含 `sign_type` 验，失败再不含
`sign_type` 验一次。

## 目录

| 文件 | 说明 |
|---|---|
| `server.mjs` | 后端主体（可独立运行，也可被 Vercel 入口复用） |
| `api/index.mjs` | Vercel Serverless 入口 |
| `vercel.json` | Vercel 路由：`/api/*`、`/pay/*` → 函数 |
| `frontend/index.html` | 已接线真实支付的前端（`deploy/index.html` 的副本 + `PAY_API` 接线；**线上 Pages 站仍用 `deploy/index.html`，未改动**） |
| `test/selftest.mjs` | 自测：签名往返、表单签名验证、各端点 |
| `.alipay-sandbox.json` | 匿名沙箱配置（0600，`.gitignore` 已排除，勿提交） |
| `data/orders.json` | 订单缓存（可丢；状态始终以支付宝查单为准） |

## 本地运行（沙箱）

```bash
node server.mjs          # 默认读 .alipay-sandbox.json，端口 3000
curl localhost:3000/api/health
# 浏览器打开 http://localhost:3000/ （已接线的前端）
# 或 GET /pay?product=single 直接下单跳沙箱收银台
```

## 接口

- `GET /` — 前端（`frontend/index.html`；无文件时返回 API 说明）
- `GET /api/health` — `{ok, env, appId(掩码), gateway, baseUrl}`
- `POST /api/pay {product: single|dinner|pack30}` — 返回 `{ok, out_trade_no, amount, form}`（签名表单 HTML）
- `GET /pay?product=single` — 直接返回自动提交表单
- `GET /api/order/:out_trade_no` — 主动查单后返回订单状态
- `GET /pay/return?...` — 支付宝同步回跳：验签 + 主动查单 → 结果页（含支付宝交易号，链接回前端 `?order=` 解锁）；无订单上下文时返回 200 中性页
- `POST /pay/notify` — 支付宝异步通知：验签 + 金额与卖家归属校验 + `notify_id` 幂等 → 返回 `success`/`fail`
- `POST /api/refund {out_trade_no, amount?, out_request_no?}` — 退款；每次新退款生成新的 `out_request_no`，重试时传原号复用；`fund_change=Y` 才记 REFUNDED，否则记 REFUND_PENDING 待退款查询确认（管理接口，生产需加鉴权）
- `GET /api/refund-query?out_trade_no=...&out_request_no=...` — 退款查询；只有 `refund_status=REFUND_SUCCESS` 表示退款成功
- `POST /api/close {out_trade_no}` — 关闭未付款交易（管理接口，生产需加鉴权；已支付订单拒绝关闭；不得主动发起真实生产关单，除非用户明确要求）

商品（服务端强制）：single ¥9.90 / dinner ¥19.90 / pack30 ¥29.90。

## 部署（二选一，见 DEPLOY.md）

1. **Vercel（推荐）**：把本目录推为一个 Vercel 项目，设置环境变量，
   前端 `frontend/index.html` 里的 `PAY_API` 填后端地址后，同步到 Pages 站。
2. **GCP 小机1号**：`deploy-gcp.sh`（systemd + nginx + nip.io 域名 + certbot 证书）。

## 生产切换

1. 作者登录 https://aipay.alipay.com → Vibe Pay → 基础收款能力 → 签约入驻
   （选个人账号，填 MCC 经营类目，传 3 张网站截图）。
2. 在支付宝开放平台创建应用，拿到生产 APP_ID，上传应用公钥，拿到支付宝公钥。
3. 把 `ALIPAY_ENV=production`、`ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`、
   `ALIPAY_PUBLIC_KEY`、`BASE_URL` 注入部署环境（Vercel 面板或 VM 的 `.env`），
   重启服务；`GET /api/health` 应显示 `env: production`。
4. 用**另一个支付宝账号**（支付宝一般不允许自己付自己的商品）支付 ¥9.9 测试单，
   在账单详情读取 28 位交易号，填进 PAYATHON 提交表单。
