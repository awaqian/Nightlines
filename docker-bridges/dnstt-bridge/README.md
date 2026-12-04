# Nightlines DNSTT Bridge (Companion VPS + Cloudflare Fronted DoH)

Cloudflare Workers terminates Layer-7 HTTP/HTTPS/WebSocket and cannot bind UDP port 53 directly.
This bridge pairs a minimal VPS `dnstt-server` (UDP 53 -> local SOCKS5/SSH) with Nightlines'
**DNSTT-aware Private DoH Relay** (`/dns-query/<subToken>`), so `dnstt-client` can tunnel through
Cloudflare even when ISPs block `1.1.1.1` or `8.8.8.8` DoH.

## DNS Records (Cloudflare Dashboard — DNS Only / Grey Cloud)

1. `A` record: `ns1.example.com` -> `<VPS_PUBLIC_IP>` (Proxy OFF)
2. `NS` record: `t.example.com` -> `ns1.example.com`

## Server Setup (VPS)

```bash
chmod +x setup.sh
./setup.sh t.example.com
```

`setup.sh` generates a Noise keypair (`server.key` / `server.pub`), starts `dnstt-server` on
`0.0.0.0:53` forwarding into a loopback-only `gost` SOCKS5 server (`127.0.0.1:1080`), and prints
the exact `dnstt-client` command pointing at your Nightlines Worker DoH URL.

## Client Command (via Nightlines DoH Relay)

Set `dnsttDomain: "t.example.com"` in Nightlines settings so `/dns-query/<token>` enables
zero-cache TXT passthrough, higher burst limits, and multi-resolver failover, then run:

```bash
dnstt-client \
  -doh https://<your-worker-domain>/dns-query/<subToken> \
  -pubkey <SERVER_PUBKEY_HEX> \
  t.example.com \
  127.0.0.1:7000
```

Point any SOCKS5 app (or Sing-box/Clash outbound) to `127.0.0.1:7000`.
