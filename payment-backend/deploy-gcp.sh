#!/bin/bash
# 酒搭子 WinePair AI 支付后端 — GCP 小机1号（e2-micro, Debian 13）部署脚本
# 在 VM 上以 root 执行：sudo bash deploy-gcp.sh
# 前置：GCP 防火墙已放行 80/443；本脚本所在目录含 server.mjs、package.json、frontend/、
#      .alipay-sandbox.json（沙箱测试用）。生产配置改 /opt/winepair-pay/.env 后重启服务。
set -euo pipefail

APP_DIR=/opt/winepair-pay
IP=$(curl -s --max-time 10 ifconfig.me || hostname -I | awk '{print $1}')
DOMAIN="${IP//./-}.nip.io"
BASE_URL="https://$DOMAIN"

echo "== 实例外网 IP: $IP ；域名: $DOMAIN =="

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nodejs npm nginx certbot python3-certbot-nginx curl > /dev/null
node --version

echo "== 部署代码到 $APP_DIR =="
mkdir -p "$APP_DIR"
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cp -r "$SCRIPT_DIR/server.mjs" "$SCRIPT_DIR/package.json" "$APP_DIR/"
cp -r "$SCRIPT_DIR/frontend" "$APP_DIR/" 2>/dev/null || true
cp "$SCRIPT_DIR/.alipay-sandbox.json" "$APP_DIR/" 2>/dev/null || true
chmod 600 "$APP_DIR/.alipay-sandbox.json" 2>/dev/null || true
mkdir -p "$APP_DIR/data"

# 生产配置模板（默认沙箱；生产时填好 /opt/winepair-pay/.env 再重启）
if [ ! -f "$APP_DIR/.env" ]; then
  cat > "$APP_DIR/.env" <<'EOF'
ALIPAY_ENV=sandbox
BASE_URL=
FRONTEND_URL=https://crazybuffon.github.io/winepair-ai/
PORT=3000
EOF
fi
# 把本次的 BASE_URL 写入 .env（仅当未设置时）
grep -q '^BASE_URL=https' "$APP_DIR/.env" || sed -i "s|^BASE_URL=.*|BASE_URL=$BASE_URL|" "$APP_DIR/.env"

echo "== systemd 服务 =="
cat > /etc/systemd/system/winepair-pay.service <<EOF
[Unit]
Description=WinePair Pay backend (Alipay AI Pay)
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=/usr/bin/node server.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable winepair-pay.service

echo "== nginx 反代 =="
cat > /etc/nginx/sites-available/winepair-pay <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
ln -sf /etc/nginx/sites-available/winepair-pay /etc/nginx/sites-enabled/winepair-pay
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

echo "== TLS 证书（Let's Encrypt） =="
certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect || {
  echo "!! certbot 失败：先检查 80 端口是否公网可达、防火墙是否放行。服务仍可通过 http 访问测试。"
}

systemctl restart winepair-pay.service
sleep 2
systemctl status winepair-pay.service --no-pager | head -8
echo "== 自检 =="
curl -s --max-time 15 "$BASE_URL/api/health" || curl -s --max-time 15 "http://127.0.0.1:3000/api/health"
echo
echo "完成。后端地址：$BASE_URL"
echo "生产切换：编辑 $APP_DIR/.env（ALIPAY_ENV=production + 生产 APP_ID/密钥 + BASE_URL），再 systemctl restart winepair-pay"
