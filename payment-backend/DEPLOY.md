# 部署指南（后端上线二选一）

后端必须有一个**公网 HTTPS 地址**，才能作为 `return_url` / `notify_url`
（支付宝只回调公网地址；本地 localhost 只能做沙箱冒烟，不能收生产通知——
不过查单是服务端主动轮询，所以即使通知不到，支付结果也能通过 `/api/order/:id` 查到）。

## 方案 A：Vercel（推荐，零服务器，最快）

前置：作者在 Muse 里授权一次 Vercel（OAuth；目前状态 `not_connected`）。

1. 把 `payment-backend/` 整个目录作为一个 Vercel 项目部署
   （根目录即本目录；`vercel.json` 已配好路由，`api/index.mjs` 为函数入口）。
2. 在 Vercel 项目面板 → Settings → Environment Variables 设置：
   - 沙箱测试：`ALIPAY_ENV=sandbox`、`ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`、
     `ALIPAY_PUBLIC_KEY`（从 `.alipay-sandbox.json` 取对应字段；
     沙箱密钥只用于测试，无真实资金风险）。
   - 生产：`ALIPAY_ENV=production`、`ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`、
     `ALIPAY_PUBLIC_KEY`（作者签约后拿到），`BASE_URL=https://<vercel 域名>`，
     `FRONTEND_URL=https://crazybuffon.github.io/winepair-ai/`。
   - **密钥只填进 Vercel 面板，绝不提交到仓库。**
3. 部署成功后访问 `https://<vercel 域名>/api/health`，应返回
   `{"ok":true,"env":"sandbox"|"production",...}`。
4. 把 `frontend/index.html` 里的 `PAY_API` 改为 `https://<vercel 域名>`，
   再把该文件同步为线上 Pages 站的 `index.html`
   （推到 `Crazybuffon/winepair-ai` 仓库；当前线上站仍是演示版，未动）。

注意：Vercel 函数是无状态的，`data/orders.json` 写在 `/tmp`、重启即丢；
订单状态始终以支付宝查单为准，不依赖本地文件。

## 方案 B：GCP 小机1号（e2-micro，免费）

实例：`gcp-e2-micro-free`，`us-central1-a`，外网 IP `136.71.129.202`，
Debian 13。域名用 `136-71-129-202.nip.io`（无需注册域名，Let's Encrypt 可签发）。

前置（需父代理 / 作者）：
- 本 VM 没有 `gcloud`，也无法直接 SSH（`Permission denied (publickey)`）。
  部署需在有 `gcloud` 的环境执行，或作者授权新的 SSH 密钥。
- GCP 防火墙需放行 80/443（默认可能只开了 22）：
  `gcloud compute firewall-rules create allow-http-https --allow tcp:80,tcp:443 --target-tags=<实例 tag> --project=free-vm-515013`
  （实例 tag 以实际为准；或在控制台 VPC 网络 → 防火墙规则里加。）
- 外网 IP 是临时的，实例重启可能变；变了要重跑脚本（域名含 IP）并更新
  `BASE_URL` / `PAY_API`。如需固定，可在 GCP 控制台把 IP 提升为静态。

部署步骤（在 VM 上执行 `deploy-gcp.sh`）：

```bash
# 1. 把本目录传到 VM（示例：gcloud scp）
gcloud compute scp --recurse payment-backend/ gcp-e2-micro-free:/tmp/payment-backend --zone=us-central1-a --project=free-vm-515013
# 2. 在 VM 上执行
gcloud compute ssh gcp-e2-micro-free --zone=us-central1-a --project=free-vm-515013
sudo bash /tmp/payment-backend/deploy-gcp.sh
# 3. 验证
curl https://136-71-129-202.nip.io/api/health
```

脚本会：装 Node 20 + nginx + certbot → 复制代码到 `/opt/winepair-pay` →
写 systemd 服务（`BASE_URL=https://136-71-129-202.nip.io`，沙箱配置用随包的
`.alipay-sandbox.json`；生产时改 `/opt/winepair-pay/.env`）→ 配 nginx 反代 →
certbot 签 TLS 证书 → 启动并自检。

## 部署后验证清单

- [ ] `GET <后端>/api/health` 返回 `ok: true`，`env` 与预期一致
- [ ] 浏览器打开前端 → 点“去支付宝支付”→ 跳到支付宝收银台（沙箱：沙箱账号登录页）
- [ ] 沙箱买家账号完成一笔 ¥9.9 支付 → 回跳页显示“支付成功”→ 点“返回酒搭子”
      → 前端 `?order=` 查单显示已支付并解锁（沙箱交易号**不能**用于提交表单）
- [ ] 生产切换后，用**另一个支付宝账号**付 ¥9.9 真实订单 → 账单详情取 28 位交易号
