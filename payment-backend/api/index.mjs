// Vercel Serverless 入口：复用 server.mjs 的 handleRequest。
// 部署方式：把 payment-backend/ 整个目录作为 Vercel 项目根目录推送，
// 在 Vercel 面板设置环境变量（见 .env.example），vercel.json 会把 /api/* 与 /pay/* 路由到这里。
// 注意：Vercel 函数是无状态的——data/orders.json 写在 /tmp，重启即丢；
// 生产订单记录以支付宝侧查单为准（/api/order/:id 每次都主动查单刷新状态），
// 本地文件仅作缓存。不要把 .alipay-sandbox.json 或生产密钥提交到仓库。
import { handleRequest } from '../server.mjs';

export default function handler(req, res) {
  handleRequest(req, res).catch((e) => {
    console.error(e);
    res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  });
}
