#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${1:-}"
if [[ -z "$DOMAIN" ]]; then
  echo "Usage: $0 <delegated-dnstt-domain>  (example: $0 t.example.com)" >&2
  exit 1
fi

mkdir -p keys
if [[ ! -f keys/server.key || ! -f keys/server.pub ]]; then
  echo "Generating Noise keypair..."
  docker run --rm -v "$PWD/keys:/etc/dnstt" ghcr.io/bugfloyd/dnstt-server:latest \
    -gen-key -privkey-file /etc/dnstt/server.key -pubkey-file /etc/dnstt/server.pub
  chmod 600 keys/server.key
fi

PUBKEY="$(tr -d '\r\n' < keys/server.pub)"
echo "DNSTT_DOMAIN=$DOMAIN" > .env
docker compose up -d

echo ""
echo "DNSTT server active on UDP :53 -> 127.0.0.1:1080 (loopback SOCKS5)"
echo "Public key: $PUBKEY"
echo ""
echo "Client command via Nightlines Private DoH Relay:"
echo "  dnstt-client -doh https://<WORKER_HOST>/dns-query/<SUB_TOKEN> -pubkey $PUBKEY $DOMAIN 127.0.0.1:7000"
