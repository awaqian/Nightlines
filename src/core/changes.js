export const INSTALLED_CHANGES = {
  version: '1.4.0',
  edition: '1.4.0',
  items: [
    {
      id: 'Protokol native Cloudflare Workers baru di luar VLESS/VMess/Trojan: Shadowsocks SIP003 over WebSocket (aes-128-gcm AEAD native Web Crypto & mode none hemat CPU), Raw TCP-over-WebSocket (/wst untuk OpenSSH/HTTP Custom/wstunnel), SOCKS5-over-WebSocket (/socks-ws untuk gost), dan transport HTTP/2 gRPC (Hunk).',
      en: 'Added native Cloudflare Workers protocols beyond VLESS/VMess/Trojan: Shadowsocks SIP003 over WebSocket (Web Crypto aes-128-gcm AEAD & low-CPU none mode), Raw TCP-over-WebSocket (/wst for OpenSSH/HTTP Custom/wstunnel), SOCKS5-over-WebSocket (/socks-ws for gost), and HTTP/2 gRPC (Hunk) transport.',
    },
    {
      id: 'Mesin Private DoH dimodularisasi ke src/core/doh.js dengan parser RFC 1035, mode DNSTT passthrough otomatis (bypass cache untuk TXT/NULL/dnsttDomain + multi-resolver failover), dan canonical POST/GET wire cache dengan TXID rewrite sesuai TTL DNS asli (30-300 detik).',
      en: 'Modularized Private DoH into src/core/doh.js with an RFC 1035 wire parser, automatic DNSTT passthrough (no-cache for TXT/NULL/dnsttDomain + multi-resolver failover), and canonical POST/GET wire caching with TXID rewrite honoring real DNS TTL (30-300s).',
    },
    {
      id: 'Paket pendamping docker-bridges/dnstt-bridge untuk menjalankan dnstt-server (UDP 53 -> loopback SOCKS5) di VPS yang dipasangkan dengan Nightlines Private DoH Relay.',
      en: 'Added docker-bridges/dnstt-bridge companion package to run dnstt-server (UDP 53 -> loopback SOCKS5) on a VPS fronted by Nightlines Private DoH Relay.',
    },
    {
      id: 'Ekspor langganan URI, Clash/Mihomo YAML, dan Sing-box JSON kini mendukung node Shadowsocks WS (v2ray-plugin) serta VLESS gRPC secara native, disertai unslop CSS untuk tampilan panel lebih bersih dan ringan.',
      en: 'Native URI, Clash/Mihomo YAML, and Sing-box JSON subscription exports now support Shadowsocks WS (v2ray-plugin) and VLESS gRPC nodes, paired with CSS unslop for a leaner panel UI.',
    },
  ],
};
