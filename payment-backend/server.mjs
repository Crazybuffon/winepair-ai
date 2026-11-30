// 酒搭子 WinePair AI — Alipay AI Pay (Vibe Pay · AI 网页应用收款) 后端
// 零依赖 Node.js (>=18)。接口：alipay.trade.page.pay（下单跳收银台）、
// alipay.trade.query（查单）、alipay.trade.refund（退款）、alipay.trade.fastpay.refund.query
// （退款查询）、alipay.trade.close（关单）、异步通知验签。签名 RSA2 (RSA-SHA256)，验签同理。
// 配置：环境变量优先；沙箱模式自动读同目录 .alipay-sandbox.json（0600，勿提交）。
// 生产配置见 .env.example。密钥只放环境变量/沙箱文件，绝不写进代码或前端。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Vercel 函数文件系统除 /tmp 外只读，订单缓存改写 /tmp；独立部署时写 ./data。
const DATA_DIR = process.env.VERCEL === '1' ? path.join('/tmp', 'winepair-pay-data') : path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const FRONTEND = path.join(__dirname, 'frontend', 'index.html');

const PRODUCTS = {
  single: { amount: '9.90', subject: '酒搭子 WinePair AI-单次完整酒评', name: '单次完整酒评', unlock: 'paid' },
  dinner: { amount: '19.90', subject: '酒搭子 WinePair AI-7道晚宴配餐方案', name: '7 道晚宴方案', unlock: 'paid' },
  pack30: { amount: '29.90', subject: '酒搭子 WinePair AI-30次畅享包', name: '30 次畅享包', unlock: 'credits30' },
};

// ---------- 配置 ----------
function pemWrap(body, label) {
  const b = body.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '');
  const chunked = b.match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${chunked}\n-----END ${label}-----\n`;
}
function loadConfig() {
  const env = process.env.ALIPAY_ENV || 'sandbox';
  const cfg = {
    env,
    gateway: process.env.ALIPAY_GATEWAY || (env === 'production'
      ? 'https://openapi.alipay.com/gateway.do'
      : 'https://openapi-sandbox.dl.alipaydev.com/gateway.do'),
    appId: process.env.ALIPAY_APP_ID || '',
    privateKey: process.env.ALIPAY_PRIVATE_KEY || '',
    alipayPublicKey: process.env.ALIPAY_PUBLIC_KEY || '',
    baseUrl: (process.env.BASE_URL || '').replace(/\/$/, ''),
    // 支付完成回跳页面的“返回”链接目标：默认 Pages 线上站；VM 自托管时也可设为后端地址。
    frontendUrl: (process.env.FRONTEND_URL || 'https://crazybuffon.github.io/winepair-ai/').replace(/\/$/, '') + '/',
    port: parseInt(process.env.PORT || '3000', 10),
  };
  if (!cfg.appId && env === 'sandbox') {
    const f = path.join(__dirname, '.alipay-sandbox.json');
    if (!fs.existsSync(f)) throw new Error('沙箱配置缺失：.alipay-sandbox.json 不存在，且未设置 ALIPAY_APP_ID');
    const sb = JSON.parse(fs.readFileSync(f, 'utf8'));
    const a = sb.appIds[0];
    cfg.appId = a.appId;
    cfg.privateKey = a.appPrivateKey; // PKCS8 base64
    cfg.alipayPublicKey = a.alipayPublicKey;
    cfg.sellerId = sb.sandboxAccounts?.partner?.userId || '';
    cfg.sellerEmail = sb.sandboxAccounts?.partner?.email || '';
    cfg.sandboxBuyer = sb.sandboxAccounts?.user || null;
  } else {
    cfg.sellerId = process.env.ALIPAY_SELLER_ID || '';
    cfg.sellerEmail = process.env.ALIPAY_SELLER_EMAIL || '';
  }
  if (!cfg.appId || !cfg.privateKey || !cfg.alipayPublicKey) {
    throw new Error('支付宝配置不完整：缺少 APP_ID / 私钥 / 支付宝公钥');
  }
  cfg.privateKeyPem = cfg.privateKey.includes('BEGIN') ? cfg.privateKey : pemWrap(cfg.privateKey, 'PRIVATE KEY');
  cfg.alipayPublicKeyPem = cfg.alipayPublicKey.includes('BEGIN') ? cfg.alipayPublicKey : pemWrap(cfg.alipayPublicKey, 'PUBLIC KEY');
  return cfg;
}
// 支付宝配置改为懒加载：Watcha 代理不依赖支付宝配置；
// 未配支付宝时只有支付宝路由报错，/api/watcha/* 与 /api/health 仍可用。
// （Vercel 上未设 ALIPAY_* 环境变量时，旧的顶层 loadConfig() 会让整个函数 500。）
let _CFG = null; let _CFG_ERR = null;
function getCfg() {
  if (_CFG) return _CFG;
  if (_CFG_ERR) throw _CFG_ERR;
  try { _CFG = loadConfig(); } catch (e) { _CFG_ERR = e; throw e; }
  return _CFG;
}
const CFG = new Proxy({}, { get(_t, prop) { return getCfg()[prop]; } });

// ---------- 爱猹收（Watcha Pay · 智能收款套件即刻收）代理 ----------
// 前端是 GitHub Pages 静态站，不能持有服务端 API Key：access / consume
// 必须经本代理转发，Key 只存在服务端环境变量。前端永远拿不到 Key。
// 配置（全部可选；未配置时代理返回 501，前端自动退回演示模式）：
//   WATCHA_API_KEY         服务端 API Key（沙箱/正式各一个，按部署环境注入，勿写进代码或仓库）
//   WATCHA_ENTITLEMENT_ID  额度权益 ID（ent_…，与 Key 同环境；沙箱 Key 配沙箱权益，正式 Key 配正式权益）
//   WATCHA_BASE_URL        默认 https://pay.watcha.cn
//   WATCHA_ENV             仅作状态展示：sandbox / live
// 映射：一个额度商品「品鉴次数包」，quota_unit=count，三个档位
//   1 次 ¥9.90（单次完整酒评）/ 7 次 ¥19.90（7 道晚宴方案）/ 30 次 ¥29.90（30 次畅享包）
function watchaConfig() {
  const fromFile = () => {
    try {
      const f = path.join(__dirname, '.watcha-sandbox.json');
      if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch { /* 无沙箱文件时忽略 */ }
    return {};
  };
  const sb = (!process.env.WATCHA_API_KEY || !process.env.WATCHA_ENTITLEMENT_ID) ? fromFile() : {};
  const key = sb.api_key || {};
  return {
    apiKey: process.env.WATCHA_API_KEY || key.token || '',
    entitlementId: process.env.WATCHA_ENTITLEMENT_ID || sb.entitlement_id || '',
    baseUrl: (process.env.WATCHA_BASE_URL || 'https://pay.watcha.cn').replace(/\/$/, ''),
    env: process.env.WATCHA_ENV || sb.environment || '',
  };
}
function watchaConfigured() {
  const w = watchaConfig();
  return Boolean(w.apiKey && w.entitlementId);
}
async function watchaCall(path, body) {
  const w = watchaConfig();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(w.baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + w.apiKey },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 时保留原文 */ }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(t);
  }
}

// 待签名字符串：除 sign 外的全部参数按字典序拼成 key=value&...。
// 注意（实测教训）：sign_type 必须包含在内——官方 Node SDK 的 sign() 就是这么做的，
// 网关验签也按含 sign_type 的串验；之前排除 sign_type 导致网关报 invalid-signature。
// 另：alipay_sdk 标识字段（page pay）同样要签、要提交，与官方 SDK 一致。
function canonical(params, { includeSignType = true } = {}) {
  return Object.entries(params)
    .filter(([k, v]) => k !== 'sign' && (includeSignType || k !== 'sign_type') && v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}
function rsa2Sign(params) {
  const content = canonical(params);
  const sign = crypto.sign('RSA-SHA256', Buffer.from(content, 'utf8'), {
    key: CFG.privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING,
  });
  return sign.toString('base64');
}
// 验签：先按含 sign_type 的串验（官方 SDK 的签约方式），失败再按不含 sign_type 的串验
// （与官方 SDK checkNotifySign 的双轨逻辑一致，兼容历史原因造成的两种签名）。
function rsa2Verify(params) {
  const sign = params.sign;
  if (!sign) return false;
  for (const includeSignType of [true, false]) {
    try {
      if (crypto.verify('RSA-SHA256', Buffer.from(canonical(params, { includeSignType }), 'utf8'), {
        key: CFG.alipayPublicKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING,
      }, Buffer.from(sign, 'base64'))) return true;
    } catch { /* try next */ }
  }
  return false;
}
function shanghaiTimestamp(d = new Date()) {
  const p = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(d).reduce((o, x) => { o[x.type] = x.value; return o; }, {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------- 订单存储（JSON 文件，原子写） ----------
function loadOrders() {
  try { return JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8')); } catch { return {}; }
}
function saveOrders(orders) {
  // 持久化失败不抛错：本地文件只是缓存，订单状态始终以支付宝查单为准。
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = ORDERS_FILE + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(orders, null, 2));
    fs.renameSync(tmp, ORDERS_FILE);
  } catch (e) { console.error('订单持久化失败（仅缓存丢失，支付宝侧可查单恢复）:', e.message); }
}
function newOutTradeNo() {
  return 'WP' + Date.now().toString() + Math.floor(1000 + Math.random() * 9000).toString();
}
// 退款请求号：每次新退款（包括新的一次部分退款）用新的；同一退款重试时复用原号（见 /api/refund）。
function newOutRequestNo() {
  return 'RF' + Date.now().toString() + Math.floor(1000 + Math.random() * 9000).toString();
}
// 无订单上下文的同步回跳：按 Skill 要求返回 200 中性页，不返回 404。
function neutralReturnPage() {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>支付结果待确认 · 酒搭子 WinePair AI</title><style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#faf6ef;color:#231a1a;margin:0;padding:40px 20px;text-align:center}.box{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e8ddd2;border-radius:16px;padding:28px}a{color:#7a1e2b}</style></head><body><div class="box"><h1>支付结果待确认</h1><p>未找到对应的订单，请确认支付已完成，或返回酒搭子重新下单。</p><p>支付结果以服务端订单查询为准。</p><p><a href="${escHtml(CFG.frontendUrl)}">返回酒搭子 →</a></p></div></body></html>`;
}

// ---------- 网关调用（query / refund / close） ----------
function extractNodeRaw(text, nodeKey) {
  const marker = `"${nodeKey}":`;
  const i = text.indexOf(marker);
  if (i < 0) return null;
  let j = i + marker.length;
  while (text[j] === ' ') j++;
  if (text[j] !== '{') return null;
  let depth = 0, inStr = false, esc = false;
  for (let k = j; k < text.length; k++) {
    const c = text[k];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; }
    else { if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}') { depth--; if (depth === 0) return text.slice(j, k + 1); } }
  }
  return null;
}
async function gatewayCall(method, biz) {
  const params = {
    app_id: CFG.appId, method, charset: 'utf-8',
    sign_type: 'RSA2', timestamp: shanghaiTimestamp(), version: '1.0',
    biz_content: JSON.stringify(biz),
  };
  params.sign = rsa2Sign(params);
  const res = await fetch(CFG.gateway, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error('网关返回非 JSON：' + text.slice(0, 200)); }
  const nodeKey = method.replace(/\./g, '_') + '_response';
  const node = json[nodeKey];
  if (!node) throw new Error('网关返回缺失 ' + nodeKey + '：' + text.slice(0, 300));
  if (json.sign) {
    const raw = extractNodeRaw(text, nodeKey);
    if (!raw) throw new Error('网关响应验签失败：无法提取原文');
    const ok = crypto.verify('RSA-SHA256', Buffer.from(raw, 'utf8'), {
      key: CFG.alipayPublicKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING,
    }, Buffer.from(json.sign, 'base64'));
    if (!ok) throw new Error('网关响应验签失败：签名不匹配');
  } else {
    throw new Error('网关响应无签名，拒绝信任：' + text.slice(0, 300));
  }
  return node;
}
async function queryTrade(outTradeNo) {
  const node = await gatewayCall('alipay.trade.query', { out_trade_no: outTradeNo });
  return node;
}
// 以查询结果为准更新本地订单；返回最新订单对象
async function refreshOrder(outTradeNo) {
  const orders = loadOrders();
  const o = orders[outTradeNo];
  if (!o) return null;
  if (o.status === 'PAID' || o.status === 'CLOSED' || o.status === 'REFUNDED') return o;
  let node;
  try { node = await queryTrade(outTradeNo); } catch (e) { o.lastError = String(e.message || e); saveOrders(orders); return o; }
  if (node.code === '10000' && (node.trade_status === 'TRADE_SUCCESS' || node.trade_status === 'TRADE_FINISHED')) {
    if (node.total_amount !== o.amount) { o.lastError = '金额不符：网关 ' + node.total_amount + ' vs 本地 ' + o.amount; saveOrders(orders); return o; }
    o.status = 'PAID'; o.trade_no = node.trade_no; o.paid_at = new Date().toISOString();
  } else if (node.code === '40004' && node.sub_code === 'ACQ.TRADE_NOT_EXIST') {
    o.status = 'UNPAID';
  } else if (node.trade_status === 'TRADE_CLOSED') {
    o.status = 'CLOSED';
  } else {
    o.status = node.trade_status === 'WAIT_BUYER_PAY' ? 'UNPAID' : (o.status || 'CREATED');
  }
  o.lastQuery = new Date().toISOString();
  saveOrders(orders);
  return o;
}

// ---------- 下单表单（alipay.trade.page.pay：本地生成签名表单，浏览器提交到网关） ----------
function buildPayForm(order, returnUrl, notifyUrl) {
  const biz = {
    out_trade_no: order.out_trade_no,
    product_code: 'FAST_INSTANT_TRADE_PAY',
    total_amount: order.amount,
    subject: order.subject,
  };
  const params = {
    app_id: CFG.appId, method: 'alipay.trade.page.pay', charset: 'utf-8',
    sign_type: 'RSA2', timestamp: shanghaiTimestamp(), version: '1.0',
    biz_content: JSON.stringify(biz),
    alipay_sdk: 'alipay-sdk-nodejs-4.0.0',
  };
  if (returnUrl) params.return_url = returnUrl;
  if (notifyUrl) params.notify_url = notifyUrl;
  params.sign = rsa2Sign(params);
  const inputs = Object.entries(params).map(([k, v]) =>
    `<input type="hidden" name="${escHtml(k)}" value="${escHtml(v)}"/>`).join('\n');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>正在跳转到支付宝…</title></head><body onload="document.forms[0].submit()"><p>正在跳转到支付宝收银台，请稍候…</p><form action="${escHtml(CFG.gateway)}" method="post">${inputs}<input type="submit" value="如果没有自动跳转，请点这里"></form></body></html>`;
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}
function sendHtml(res, code, html) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function resultPage(order, note) {
  const paid = order.status === 'PAID';
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>支付${paid ? '成功' : '结果'} · 酒搭子 WinePair AI</title><style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#faf6ef;color:#231a1a;margin:0;padding:40px 20px;text-align:center}.box{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e8ddd2;border-radius:16px;padding:28px}h1{color:${paid ? '#1e7a4c' : '#7a1e2b'}}a{color:#7a1e2b}</style></head><body><div class="box"><h1>${paid ? '✅ 支付成功' : '支付结果：' + escHtml(order.status)}</h1><p>订单号：${escHtml(order.out_trade_no)}</p><p>商品：${escHtml(order.productName)} · ¥${escHtml(order.amount)}</p>${order.trade_no ? `<p>支付宝交易号：${escHtml(order.trade_no)}</p>` : ''}<p>${escHtml(note || '')}</p><p><a href="${escHtml(CFG.frontendUrl)}?order=${escHtml(order.out_trade_no)}">返回酒搭子解锁内容 →</a></p><p style="color:#7a6f6a;font-size:13px">支付结果以服务端订单查询为准；如页面显示未支付，请稍等片刻后刷新重试。</p></div></body></html>`;
}

// 请求处理函数（导出，供 Vercel Serverless 入口 api/index.mjs 复用）
export async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    // Vercel 的 rewrite 会把请求 URL 改写成目标路径（如 /api/index.mjs），原始路径由
    // vercel.json 放在 __p 查询参数里传进来；本地直跑时没有 __p，直接用 pathname。
    const p = url.searchParams.get('__p') || url.pathname;

    if (req.method === 'GET' && p === '/api/health') {
      const w = watchaConfig();
      const watcha = { configured: watchaConfigured(), env: w.env || null };
      try {
        const c = getCfg();
        return sendJson(res, 200, { ok: true, env: c.env, appId: c.appId.slice(0, 4) + '****' + c.appId.slice(-4), gateway: c.gateway, baseUrl: c.baseUrl || null, alipayConfigured: true, watcha });
      } catch (e) {
        return sendJson(res, 200, { ok: true, env: null, alipayConfigured: false, alipayError: String((e && e.message) || e), watcha });
      }
    }
    if (req.method === 'GET' && p === '/') {
      if (fs.existsSync(FRONTEND)) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return fs.createReadStream(FRONTEND).pipe(res); }
      return sendHtml(res, 200, '<h1>WinePair Pay API</h1><p>POST /api/pay 创建订单；GET /pay?product=single 直接下单跳转。</p>');
    }
    // 浏览器直接打开下单：GET /pay?product=single → 返回自动提交表单
    if (req.method === 'GET' && p === '/pay') {
      const product = PRODUCTS[url.searchParams.get('product') || ''];
      if (!product) return sendJson(res, 400, { ok: false, error: '未知商品 product，应为 single/dinner/pack30' });
      const orders = loadOrders();
      const order = { out_trade_no: newOutTradeNo(), product: url.searchParams.get('product'), productName: product.name, amount: product.amount, subject: product.subject, status: 'CREATED', created_at: new Date().toISOString() };
      orders[order.out_trade_no] = order; saveOrders(orders);
      const base = CFG.baseUrl || `http://localhost:${CFG.port}`;
      const form = buildPayForm(order, `${base}/pay/return`, base.startsWith('http://localhost') ? null : `${base}/pay/notify`);
      return sendHtml(res, 200, form);
    }
    // 前端调用：POST /api/pay {product} → 返回表单 HTML（前端注入提交）
    if (req.method === 'POST' && p === '/api/pay') {
      const body = JSON.parse(await readBody(req) || '{}');
      const product = PRODUCTS[body.product || ''];
      if (!product) return sendJson(res, 400, { ok: false, error: '未知商品 product，应为 single/dinner/pack30' });
      const orders = loadOrders();
      const order = { out_trade_no: newOutTradeNo(), product: body.product, productName: product.name, amount: product.amount, subject: product.subject, status: 'CREATED', created_at: new Date().toISOString() };
      orders[order.out_trade_no] = order; saveOrders(orders);
      const base = CFG.baseUrl || `http://localhost:${CFG.port}`;
      const form = buildPayForm(order, `${base}/pay/return`, base.startsWith('http://localhost') ? null : `${base}/pay/notify`);
      return sendJson(res, 200, { ok: true, out_trade_no: order.out_trade_no, amount: order.amount, form });
    }
    // 同步回跳：GET /pay/return?...（支付宝 GET 参数）→ 验签 + 主动查单 → 结果页
    // 无订单上下文（缺 out_trade_no 或订单不存在）时按 Skill 要求返回 200 中性页，不返回 404。
    if (req.method === 'GET' && p === '/pay/return') {
      const params = Object.fromEntries(url.searchParams.entries());
      const outTradeNo = params.out_trade_no || '';
      const orders = loadOrders();
      const order = orders[outTradeNo];
      if (!order) return sendHtml(res, 200, neutralReturnPage());
      if (!rsa2Verify(params)) {
        return sendHtml(res, 200, resultPage(order, '同步回跳验签未通过：结果以服务端主动查询为准，正在确认中，请稍后刷新。'));
      }
      const fresh = await refreshOrder(outTradeNo);
      return sendHtml(res, 200, resultPage(fresh, fresh.status === 'PAID' ? '已通过支付宝订单查询确认收款。' : '同步回跳已验签，但查询显示尚未支付成功；如已付款请稍等片刻后刷新。'));
    }
    // 异步通知：POST /pay/notify（表单）→ 验签 → 校验 → 幂等更新 → success/fail
    if (req.method === 'POST' && p === '/pay/notify') {
      const raw = await readBody(req);
      const params = Object.fromEntries(new URLSearchParams(raw).entries());
      if (!rsa2Verify(params)) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('fail'); }
      const orders = loadOrders();
      const order = orders[params.out_trade_no || ''];
      if (!order) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('fail'); }
      if (params.app_id !== CFG.appId || params.total_amount !== order.amount) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('fail'); }
      // 卖家归属校验：配置了卖家 ID/邮箱时，通知带有的卖家字段必须一致（按 Skill 通知契约第 6/7 条）。
      if (CFG.sellerId && params.seller_id && params.seller_id !== CFG.sellerId) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('fail'); }
      if (CFG.sellerEmail && params.seller_email && params.seller_email !== CFG.sellerEmail) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('fail'); }
      // notify_id 幂等：同一通知只处理一次，重复推送直接回 success。
      order.notifyIds = order.notifyIds || [];
      if (params.notify_id && order.notifyIds.includes(params.notify_id)) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('success'); }
      if (params.notify_id) { order.notifyIds.push(params.notify_id); saveOrders(orders); }
      const isPayEvent = (params.trade_status === 'TRADE_SUCCESS' || params.trade_status === 'TRADE_FINISHED')
        && !params.out_biz_no && !params.gmt_refund && !params.refund_fee;
      if (isPayEvent) {
        if (order.status !== 'PAID') { order.status = 'PAID'; order.trade_no = params.trade_no; order.paid_at = new Date().toISOString(); saveOrders(orders); }
      } else if (params.trade_status === 'TRADE_CLOSED') {
        if (order.status !== 'PAID') { order.status = 'CLOSED'; saveOrders(orders); }
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('success');
    }
    // 订单查询：GET /api/order/:out_trade_no → 服务端主动查单后返回（前端解锁唯一依据）
    if (req.method === 'GET' && p.startsWith('/api/order/')) {
      const outTradeNo = decodeURIComponent(p.slice('/api/order/'.length));
      const order = await refreshOrder(outTradeNo);
      if (!order) return sendJson(res, 404, { ok: false, error: '订单不存在' });
      return sendJson(res, 200, { ok: true, out_trade_no: order.out_trade_no, product: order.product, productName: order.productName, amount: order.amount, status: order.status, trade_no: order.trade_no || null, unlock: order.status === 'PAID' ? PRODUCTS[order.product].unlock : null });
    }
    if (req.method === 'GET' && p === '/api/orders') {
      const orders = loadOrders();
      const list = Object.values(orders).map((o) => ({ out_trade_no: o.out_trade_no, product: o.product, amount: o.amount, status: o.status, trade_no: o.trade_no || null, created_at: o.created_at }));
      return sendJson(res, 200, { ok: true, orders: list });
    }
    // 退款（管理接口，生产需加鉴权；当前仅本地/沙箱调试用）：POST /api/refund {out_trade_no, amount?, out_request_no?}
    // 按 Skill 通用契约：每次新退款用新的 out_request_no；同一退款重试时传原 out_request_no 复用。
    // code=10000 只代表受理成功；fund_change=Y 才通常表示资金已变，N/缺失时订单记 REFUND_PENDING，
    // 须用同一 out_request_no 调 /api/refund-query 确认，refund_status=REFUND_SUCCESS 才算退款成功。
    if (req.method === 'POST' && p === '/api/refund') {
      const body = JSON.parse(await readBody(req) || '{}');
      const orders = loadOrders();
      const order = orders[body.out_trade_no || ''];
      if (!order) return sendJson(res, 404, { ok: false, error: '订单不存在' });
      const outRequestNo = body.out_request_no || newOutRequestNo();
      const node = await gatewayCall('alipay.trade.refund', { out_trade_no: order.out_trade_no, refund_amount: body.amount || order.amount, refund_reason: '测试退款', out_request_no: outRequestNo });
      order.refunds = order.refunds || [];
      const rec = { out_request_no: outRequestNo, amount: body.amount || order.amount, code: node.code, fund_change: node.fund_change || null, at: new Date().toISOString() };
      order.refunds.push(rec);
      if (node.code === '10000' && node.fund_change === 'Y') { order.status = 'REFUNDED'; rec.status = 'REFUNDED'; }
      else if (node.code === '10000') { order.status = 'REFUND_PENDING'; rec.status = 'PENDING_QUERY'; }
      else { rec.status = 'FAILED'; }
      saveOrders(orders);
      return sendJson(res, 200, { ok: node.code === '10000', out_request_no: outRequestNo, node });
    }
    // 退款查询：GET /api/refund-query?out_trade_no=...&out_request_no=...（out_request_no 必填）
    // 建议退款请求后至少间隔 10 秒再查；只有 refund_status=REFUND_SUCCESS 表示退款成功。
    if (req.method === 'GET' && p === '/api/refund-query') {
      const outTradeNo = url.searchParams.get('out_trade_no') || '';
      const outRequestNo = url.searchParams.get('out_request_no') || '';
      if (!outRequestNo) return sendJson(res, 400, { ok: false, error: '缺少 out_request_no' });
      const orders = loadOrders();
      const order = orders[outTradeNo];
      if (!order) return sendJson(res, 404, { ok: false, error: '订单不存在' });
      const node = await gatewayCall('alipay.trade.fastpay.refund.query', { out_trade_no: outTradeNo, out_request_no: outRequestNo });
      if (node.refund_status === 'REFUND_SUCCESS') {
        order.status = 'REFUNDED';
        const rec = (order.refunds || []).find((r) => r.out_request_no === outRequestNo);
        if (rec) rec.status = 'REFUNDED';
        saveOrders(orders);
      }
      return sendJson(res, 200, { ok: node.code === '10000', node });
    }
    // 关闭交易（管理接口，生产需加鉴权；当前仅本地/沙箱调试用）：POST /api/close {out_trade_no}
    // 只用于关闭未付款交易；关闭成功后该交易不可继续支付。不得主动发起真实生产关单，除非用户明确要求。
    if (req.method === 'POST' && p === '/api/close') {
      const body = JSON.parse(await readBody(req) || '{}');
      const orders = loadOrders();
      const order = orders[body.out_trade_no || ''];
      if (!order) return sendJson(res, 404, { ok: false, error: '订单不存在' });
      if (order.status === 'PAID') return sendJson(res, 400, { ok: false, error: '已支付订单不可关闭' });
      const node = await gatewayCall('alipay.trade.close', { out_trade_no: order.out_trade_no });
      if (node.code === '10000') { order.status = 'CLOSED'; saveOrders(orders); }
      return sendJson(res, 200, { ok: node.code === '10000', node });
    }
    // ---------- 爱猹收代理 ----------
    // GET /api/watcha/status：前端开机自检（不含任何密钥），返回是否已配置。
    if (req.method === 'GET' && p === '/api/watcha/status') {
      const w = watchaConfig();
      return sendJson(res, 200, { ok: true, configured: watchaConfigured(), baseUrl: w.baseUrl, env: w.env || null, entitlementConfigured: Boolean(w.entitlementId) });
    }
    // POST /api/watcha/access {user_id} → 转发 POST /v1/entitlements/access。
    // 返回上游原文（access / entitlement / purchase）。未配置返回 501，前端退回演示模式。
    if (req.method === 'POST' && p === '/api/watcha/access') {
      if (!watchaConfigured()) return sendJson(res, 501, { ok: false, error: 'watcha_not_configured' });
      const body = JSON.parse(await readBody(req) || '{}');
      const userId = String(body.user_id || '');
      if (!userId || userId.length > 128) return sendJson(res, 400, { ok: false, error: 'user_id 无效' });
      const w = watchaConfig();
      const r = await watchaCall('/v1/entitlements/access', { entitlement_id: w.entitlementId, user_id: userId });
      if (r.json) return sendJson(res, r.status, { ok: r.status < 300, ...r.json });
      return sendJson(res, r.status || 502, { ok: false, error: 'watcha 上游返回非 JSON', detail: (r.text || '').slice(0, 200) });
    }
    // POST /api/watcha/consume {user_id, amount, idempotency_key} → 转发 POST /v1/entitlements/consume。
    // 幂等键由前端按“一次业务操作”生成并在重试时复用；超时不换键重扣，以上游返回为准。
    if (req.method === 'POST' && p === '/api/watcha/consume') {
      if (!watchaConfigured()) return sendJson(res, 501, { ok: false, error: 'watcha_not_configured' });
      const body = JSON.parse(await readBody(req) || '{}');
      const userId = String(body.user_id || '');
      const amount = Number(body.amount);
      const key = String(body.idempotency_key || '');
      if (!userId || userId.length > 128) return sendJson(res, 400, { ok: false, error: 'user_id 无效' });
      if (!Number.isInteger(amount) || amount < 1) return sendJson(res, 400, { ok: false, error: 'amount 须为正整数' });
      if (!key || key.length > 128) return sendJson(res, 400, { ok: false, error: 'idempotency_key 无效' });
      const w = watchaConfig();
      const r = await watchaCall('/v1/entitlements/consume', { entitlement_id: w.entitlementId, user_id: userId, amount, idempotency_key: key });
      if (r.json) return sendJson(res, r.status, { ok: r.status < 300, ...r.json });
      return sendJson(res, r.status || 502, { ok: false, error: 'watcha 上游返回非 JSON', detail: (r.text || '').slice(0, 200) });
    }
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }); return res.end(); }
    return sendJson(res, 404, { ok: false, error: 'not found: ' + p });
  } catch (e) {
    console.error(e);
    return sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
}

// 独立运行模式（node server.mjs）：起 HTTP 服务；Vercel 环境下由 api/index.mjs 调用 handleRequest，不起监听。
// 监听端口不依赖支付宝配置（懒加载后 CFG.port 会抛错），配置信息只在回调里按需读取。
if (process.env.VERCEL !== '1') {
  const server = http.createServer((req, res) => { handleRequest(req, res).catch(e => { console.error(e); sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }); });
  const port = parseInt(process.env.PORT || '3000', 10);
  server.listen(port, () => {
    let info = '';
    try { const c = getCfg(); info = ` env=${c.env} appId=${c.appId.slice(0, 4)}**** gateway=${c.gateway}`; } catch (e) { info = ` (alipay 未配置: ${String((e && e.message) || e)})`; }
    console.log(`WinePair Pay backend listening on :${port}${info}`);
  });
}

// Vercel 把根目录的 server.mjs 当作函数入口加载，要求默认导出为函数或服务；
// 缺少默认导出时每次调用都报 "Invalid export ... The default export must be a function or server"。
// （api/index.mjs 同样复用 handleRequest；两者均可作为入口。）
export default handleRequest;
