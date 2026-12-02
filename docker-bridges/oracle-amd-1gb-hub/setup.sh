#!/usr/bin/env bash
set -euo pipefail

# Nightlines Hub Setup untuk Oracle Cloud AMD Micro (1 GB RAM)
# Menginstal Swap, BBR, Docker, sertifikat ECDSA, kunci REALITY, membuka firewall Oracle (iptables/ufw),
# dan menjalankan sing-box + cloudflared.

WORKDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$WORKDIR"

if [[ $EUID -ne 0 ]]; then
  echo "Jalankan script ini sebagai root: sudo bash setup.sh"
  exit 1
fi

echo "==> [1/6] Membuat swap 1 GB (cadangan aman untuk VM 1 GB RAM)..."
if ! swapon --show | grep -q '/swapfile'; then
  fallocate -l 1024M /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  if ! grep -q '/swapfile' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
fi

echo "==> [2/6] Mengaktifkan TCP BBR dan tuning buffer UDP Hysteria2..."
cat >/etc/sysctl.d/99-nightlines-hub.conf <<'EOF'
vm.swappiness=20
net.core.default_qdisc=fq
net.ipv4.tcp_congestion_control=bbr
net.core.rmem_max=4194304
net.core.wmem_max=4194304
net.core.rmem_default=1048576
net.core.wmem_default=1048576
EOF
sysctl --system >/dev/null

echo "==> [3/6] Memeriksa Docker & Docker Compose..."
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y ca-certificates curl openssl
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

if ! docker compose version >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y docker-compose-plugin
fi

echo "==> [4/6] Menyiapkan kredensial, sertifikat Hysteria2, dan kunci VLESS REALITY..."
mkdir -p config certs

REALITY_SNI="${REALITY_SNI:-www.samsung.com}"
HY2_SNI="${HY2_SNI:-bing.com}"

UUID="$(cat /proc/sys/kernel/random/uuid)"
HY2_PASS="$(openssl rand -hex 16)"
SOCKS_USER="nl_vpc"
SOCKS_PASS="$(openssl rand -hex 16)"
REALITY_SID="$(openssl rand -hex 4)"

KEYS_OUT="$(docker run --rm ghcr.io/sagernet/sing-box:latest generate reality-keypair)"
REALITY_PRIV="$(echo "$KEYS_OUT" | awk '/PrivateKey:/ {print $2}')"
REALITY_PUB="$(echo "$KEYS_OUT" | awk '/PublicKey:/ {print $2}')"

if [[ ! -f certs/hy2.key || ! -f certs/hy2.crt ]]; then
  openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -keyout certs/hy2.key -out certs/hy2.crt \
    -subj "/CN=${HY2_SNI}" -days 3650 >/dev/null 2>&1
  chmod 600 certs/hy2.key
fi

sed \
  -e "s|__UUID__|${UUID}|g" \
  -e "s|__REALITY_SNI__|${REALITY_SNI}|g" \
  -e "s|__REALITY_PRIV__|${REALITY_PRIV}|g" \
  -e "s|__REALITY_SID__|${REALITY_SID}|g" \
  -e "s|__HY2_PASS__|${HY2_PASS}|g" \
  -e "s|__SOCKS_USER__|${SOCKS_USER}|g" \
  -e "s|__SOCKS_PASS__|${SOCKS_PASS}|g" \
  config/singbox.template.json > config/singbox.json

if [[ ! -f .env ]]; then
  read -r -p "Masukkan CLOUDFLARE_TUNNEL_TOKEN (kosongkan jika hanya ingin VLESS+REALITY & Hysteria2): " CF_TOKEN || true
  cat >.env <<EOF
CLOUDFLARE_TUNNEL_TOKEN=${CF_TOKEN:-}
CLOUDFLARED_PROTOCOL=auto
EOF
  chmod 600 .env
fi

echo "==> [5/6] Membuka port 443/tcp & 443/udp di firewall OS (termasuk Oracle iptables)..."
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 443/tcp >/dev/null
  ufw allow 443/udp >/dev/null
fi
if command -v iptables >/dev/null 2>&1; then
  iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
  iptables -C INPUT -p udp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p udp --dport 443 -j ACCEPT
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save >/dev/null 2>&1 || true
  fi
fi

echo "==> [6/6] Menjalankan container..."
if grep -q '^CLOUDFLARE_TUNNEL_TOKEN=.\+' .env; then
  docker compose up -d
else
  docker compose up -d singbox
  echo "Catatan: CLOUDFLARE_TUNNEL_TOKEN kosong, jadi hanya singbox yang dijalankan."
fi

PUBLIC_IP="$(curl -4 -fsS https://api.ipify.org || echo 'YOUR_ORACLE_IP')"

cat <<EOF

====================================================================
SETUP SELESAI — NIGHTLINES ORACLE AMD 1 GB HUB
====================================================================
PENTING (Oracle Cloud): Pastikan Ingress Rule TCP 443 dan UDP 443
sudah dibuka di Oracle Cloud Console -> VCN -> Security List!

1) Target Cloudflare Zero Trust Tunnel (Workers VPC -> Nightlines):
   - Service URL : tcp://127.0.0.1:1080
   - SOCKS5 Auth : ${SOCKS_USER} : ${SOCKS_PASS}
   (Port 1080 hanya terbuka di 127.0.0.1, aman dari scan publik)

2) VLESS + REALITY URI (TCP Utama):
   vless://${UUID}@${PUBLIC_IP}:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=${REALITY_SNI}&fp=chrome&pbk=${REALITY_PUB}&sid=${REALITY_SID}&type=tcp#Oracle-VLESS-REALITY

3) Hysteria2 URI (UDP Throughput / Video):
   hysteria2://${HY2_PASS}@${PUBLIC_IP}:443/?insecure=1&sni=${HY2_SNI}#Oracle-Hysteria2

Cek status RAM & container:
   free -m && docker stats --no-stream
====================================================================
EOF
