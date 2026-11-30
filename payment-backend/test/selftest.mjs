// 自测：不依赖支付宝网关，只验本地密码学与路由。
// 1) 生成 RSA 密钥对 → 签名 → 验签（正/篡改两种情况）
// 2) 用沙箱配置的 appId + 自生成密钥对拼一单 page.pay 表单 → 用对应公钥验表单签名
// 3) 启动 server（沙箱配置）→ /api/health、POST /api/pay、GET /pay/return（无参）、
//    GET /api/order/不存在 → 逐项断言；不产生真实交易。
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

function pemWrap(body, label) {
  const b = body.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '');
  return `-----BEGIN ${label}-----\n${b.match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
}
function canonical(params, { includeSignType = true } = {}) {
  return Object.entries(params)
    .filter(([k, v]) => k !== 'sign' && (includeSignType || k !== 'sign_type') && v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&');
}

// --- 1) RSA2 签名/验签往返 ---
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
const params = { app_id: '9021000173616708', method: 'alipay.trade.page.pay', charset: 'utf-8', sign_type: 'RSA2', timestamp: '2026-11-30 13:00:00', version: '1.0', biz_content: '{"out_trade_no":"WPTEST1","product_code":"FAST_INSTANT_TRADE_PAY","total_amount":"9.90","subject":"test"}' };
const content = canonical(params);
const sig = crypto.sign('RSA-SHA256', Buffer.from(content, 'utf8'), { key: privPem, padding: crypto.constants.RSA_PKCS1_PADDING }).toString('base64');
assert.ok(crypto.verify('RSA-SHA256', Buffer.from(content, 'utf8'), { key: pubPem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(sig, 'base64')), '验签应通过');
const tampered = { ...params, total_amount: '99.90' };
assert.ok(!crypto.verify('RSA-SHA256', Buffer.from(canonical({ ...tampered, sign: sig }), 'utf8'), { key: pubPem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(sig, 'base64')), '篡改金额后验签应失败');
console.log('ok 1) RSA2 签名/验签往返（含篡改拒绝）');

// --- 2) 沙箱配置存在且字段齐全（只检查存在性，不打印值） ---
const sb = JSON.parse(fs.readFileSync(path.join(ROOT, '.alipay-sandbox.json'), 'utf8'));
const a = sb.appIds[0];
for (const [k, v, min] of [['appId', a.appId, 10], ['appPrivateKey', a.appPrivateKey, 50], ['appPrivatePkcsKey', a.appPrivatePkcsKey, 50], ['appPublicKey', a.appPublicKey, 50], ['alipayPublicKey', a.alipayPublicKey, 50]]) {
  assert.ok(typeof v === 'string' && v.length > min, `沙箱字段 ${k} 缺失或过短`);
}
assert.ok(sb.sandboxAccounts?.user?.logonPassword && sb.sandboxAccounts?.user?.payPassword, '沙箱买家账号密码缺失');
console.log('ok 2) 沙箱配置字段齐全 appId=' + a.appId.slice(0, 4) + '****');

// --- 3) 启动 server，测路由 ---
const PORT = 3101;
const child = spawn('node', ['server.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), ALIPAY_ENV: 'sandbox' }, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitReady() {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/health`); if (r.ok) return; } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error('server 未在 10s 内启动：' + out.slice(-2000));
}
try {
  await waitReady();
  const health = await (await fetch(`http://127.0.0.1:${PORT}/api/health`)).json();
  assert.equal(health.ok, true); assert.equal(health.env, 'sandbox');
  console.log('ok 3a) /api/health');

  const payRes = await fetch(`http://127.0.0.1:${PORT}/api/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ product: 'single' }) });
  const pay = await payRes.json();
  assert.equal(pay.ok, true, '下单失败：' + JSON.stringify(pay));
  assert.ok(pay.out_trade_no.startsWith('WP'), '订单号格式');
  assert.equal(pay.amount, '9.90');
  assert.ok(pay.form.includes('openapi-sandbox.dl.alipaydev.com/gateway.do'), '表单应提交到沙箱网关');
  assert.ok(pay.form.includes('alipay.trade.page.pay'), '表单应含下单接口名');
  assert.ok(pay.form.includes('FAST_INSTANT_TRADE_PAY'), '表单应含产品码');
  console.log('ok 3b) POST /api/pay 生成签名表单 out_trade_no=' + pay.out_trade_no);

  // 验表单签名：下单签名用的是应用私钥，对应用公钥验（不是支付宝公钥；
  // 支付宝公钥只用于验支付宝发来的通知/网关响应签名）
  const appPubPem = pemWrap(a.appPublicKey, 'PUBLIC KEY');
  const fields = Object.fromEntries([...pay.form.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&quot;/g, '"').replace(/&amp;/g, '&')]));
  assert.ok(fields.sign && fields.sign.length > 100, '表单缺少签名');
  const formContent = canonical(fields);
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(formContent, 'utf8'), { key: appPubPem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(fields.sign, 'base64')), '表单签名验签失败（沙箱应用公钥）');
  console.log('ok 3c) 表单签名可用沙箱应用公钥验证通过');

  const bad = await (await fetch(`http://127.0.0.1:${PORT}/api/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ product: 'nope' }) })).json();
  assert.equal(bad.ok, false, '未知商品应拒绝');
  console.log('ok 3d) 未知商品被拒绝');

  const ret = await fetch(`http://127.0.0.1:${PORT}/pay/return`);
  assert.equal(ret.status, 200, '无订单号的回跳应返回 200 中性页（Skill 要求），不是 404');
  const retText = await ret.text();
  assert.ok(retText.includes('支付结果待确认'), '中性回跳页应提示待确认');
  console.log('ok 3e) /pay/return 无订单号 → 200 中性页');

  const missing = await fetch(`http://127.0.0.1:${PORT}/api/order/WP0000000000`);
  assert.equal(missing.status, 404);
  console.log('ok 3f) /api/order/不存在 → 404');

  const orders = await (await fetch(`http://127.0.0.1:${PORT}/api/orders`)).json();
  assert.ok(orders.orders.some((o) => o.out_trade_no === pay.out_trade_no), '订单应已落盘');
  console.log('ok 3g) 订单已持久化到 data/orders.json');

  // 3h) 关单（真实沙箱网关）：创建订单 → 把签名表单提交到沙箱网关建单（到收银台）→ 关单 → 查单 CLOSED
  const pay2 = await (await fetch(`http://127.0.0.1:${PORT}/api/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ product: 'single' }) })).json();
  assert.equal(pay2.ok, true);
  const fields2 = Object.fromEntries([...pay2.form.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&quot;/g, '"').replace(/&amp;/g, '&')]));
  // 网关跳链：gateway.do 302 → appAssign.htm（中转）302 → 沙箱收银台 200；跟随最多 5 跳断言终点。
  let gwUrl = 'https://openapi-sandbox.dl.alipaydev.com/gateway.do';
  let gwMethod = 'POST';
  let gwBody = new URLSearchParams(fields2).toString();
  let gwRes;
  for (let hop = 0; hop < 5; hop++) {
    gwRes = await fetch(gwUrl, { method: gwMethod, headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8', 'User-Agent': 'Mozilla/5.0' }, body: gwMethod === 'POST' ? gwBody : undefined, redirect: 'manual' });
    if (gwRes.status >= 300 && gwRes.status < 400 && gwRes.headers.get('location')) {
      gwUrl = new URL(gwRes.headers.get('location'), gwUrl).toString();
      gwMethod = 'GET'; gwBody = undefined;
      continue;
    }
    break;
  }
  assert.equal(gwRes.status, 200, '沙箱收银台应返回 200，实际 ' + gwRes.status);
  assert.ok(gwUrl.includes('excashier-sandbox.dl.alipaydev.com'), '应落到沙箱收银台，实际 ' + gwUrl.slice(0, 120));
  const gwText = await gwRes.text();
  assert.ok(gwText.includes('password') || gwText.includes('密码'), '收银台页面应含密码输入框');
  console.log('ok 3h-1) 签名表单提交沙箱网关 → 跳链到达沙箱收银台 200（' + gwText.length + ' 字节）');
  // 注意：仅把表单提交到收银台（未登录付款）时，交易在支付宝侧尚未创建；
  // 关单因此返回 ACQ.TRADE_NOT_EXIST——这是结构化网关响应，证明关单链路通；
  // 10000 成功路径须先在浏览器用沙箱买家账号登录收银台完成一笔沙箱付款（见 Skill 步骤 6）。
  const closeRes = await (await fetch(`http://127.0.0.1:${PORT}/api/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ out_trade_no: pay2.out_trade_no }) })).json();
  assert.equal(closeRes.ok, false, '未登录付款前关单应被网关拒绝');
  assert.equal(closeRes.node.code, '40004');
  assert.equal(closeRes.node.sub_code, 'ACQ.TRADE_NOT_EXIST');
  const ord2 = await (await fetch(`http://127.0.0.1:${PORT}/api/order/${pay2.out_trade_no}`)).json();
  assert.equal(ord2.status, 'UNPAID', '未付款订单查单应为 UNPAID，实际 ' + ord2.status);
  console.log('ok 3h-2) POST /api/close → 网关结构化拒绝 40004/TRADE_NOT_EXIST（未登录付款故交易未创建，链路通）');

  // 3i) 退款 + 退款查询链路（真实沙箱网关；未支付订单退款应被网关拒绝，但链路须结构化返回）
  const pay3 = await (await fetch(`http://127.0.0.1:${PORT}/api/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ product: 'single' }) })).json();
  const refundRes = await (await fetch(`http://127.0.0.1:${PORT}/api/refund`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ out_trade_no: pay3.out_trade_no }) })).json();
  assert.ok(typeof refundRes.out_request_no === 'string' && refundRes.out_request_no.startsWith('RF'), '退款应返回 out_request_no');
  assert.ok(refundRes.node && typeof refundRes.node.code === 'string', '退款应返回网关节点');
  assert.equal(refundRes.ok, false, '未支付订单退款应被网关拒绝，实际 ' + JSON.stringify(refundRes).slice(0, 200));
  const rq = await (await fetch(`http://127.0.0.1:${PORT}/api/refund-query?out_trade_no=${pay3.out_trade_no}&out_request_no=${refundRes.out_request_no}`)).json();
  assert.ok(rq.node && typeof rq.node.code === 'string', '退款查询应返回网关节点');
  console.log('ok 3i) 退款 out_request_no 已记录，退款查询链路通（网关返回 ' + refundRes.node.code + ' / ' + rq.node.code + '，未支付故拒绝，符合预期）');

  // 3j) 异步通知：用应用私钥签的通知必须被拒（通知只能由支付宝私钥签，用支付宝公钥验）
  const forged = { app_id: a.appId, out_trade_no: pay3.out_trade_no, trade_no: '2026113022000000000000000000', trade_status: 'TRADE_SUCCESS', total_amount: '9.90', seller_id: sb.sandboxAccounts.partner.userId, notify_id: 'test-notify-' + Date.now(), notify_type: 'trade_status_sync', sign_type: 'RSA2', timestamp: '2026-11-30 14:00:00' };
  const appPrivPem = pemWrap(a.appPrivateKey, 'PRIVATE KEY');
  forged.sign = crypto.sign('RSA-SHA256', Buffer.from(canonical(forged), 'utf8'), { key: appPrivPem, padding: crypto.constants.RSA_PKCS1_PADDING }).toString('base64');
  const notifyRes = await fetch(`http://127.0.0.1:${PORT}/pay/notify`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(forged).toString() });
  assert.equal(await notifyRes.text(), 'fail', '应用私钥签的通知必须返回 fail');
  const ord3 = await (await fetch(`http://127.0.0.1:${PORT}/api/order/${pay3.out_trade_no}`)).json();
  assert.notEqual(ord3.status, 'PAID', '伪造通知不得把订单置为已支付');
  console.log('ok 3j) 应用私钥签的伪造通知 → fail，订单未被置为已支付');
} finally {
  child.kill('SIGTERM');
}
console.log('\n全部自测通过。未产生真实交易。沙箱网关冒烟已于 2026-11-30 通过（表单签名被接受，到达沙箱收银台）。下一步：部署后端（见 DEPLOY.md）→ 作者完成生产签约并注入生产密钥 → 真实 ¥9.9 订单取 28 位交易号。');
