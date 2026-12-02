export const INSTALLED_CHANGES = {
  version: '1.0.0',
  edition: '1.0.0',
  items: [
    {
      id: 'Rilis publik perdana Nightlines v1.0.0 sebagai bundel tunggal ES Module (< 1 MiB) untuk Cloudflare Workers & Pages dengan kompatibilitas runtime 2026-11-26.',
      en: 'Initial public release of Nightlines v1.0.0 as a single ES Module bundle (< 1 MiB) for Cloudflare Workers & Pages on the 2026-11-26 runtime.',
    },
    {
      id: 'Dukungan inbound VLESS (WebSocket + XHTTP stream-one/packet-up + XMUX), VMess AEAD (alterId=0), Trojan (SHA-224), Private DoH (RFC 8484 + JSON), dan Official Telegram Web Proxy.',
      en: 'Multi-protocol inbound support for VLESS (WebSocket + XHTTP stream-one/packet-up + XMUX), VMess AEAD (alterId=0), Trojan (SHA-224), Private DoH (RFC 8484 + JSON), and Official Telegram Web Proxy.',
    },
    {
      id: 'Primary Outbound Chain fail-closed anti-bocor (SOCKS4/4a, SOCKS5/5h, HTTPS CONNECT) dengan impor Clash YAML, Sing-box JSON, Xray JSON, dan URI.',
      en: 'Fail-closed anti-leak Primary Outbound Chain (SOCKS4/4a, SOCKS5/5h, HTTPS CONNECT) with Clash YAML, Sing-box JSON, Xray JSON, and URI import.',
    },
    {
      id: 'Enkripsi cfApi.token at-rest (AES-256-GCM), proteksi CSRF/CSP/SameSite=Strict, Mode Stealth dengan adminPath kustom, dan Self-Updater ber-pin kunci publik Ed25519 (fail-closed).',
      en: 'At-rest AES-256-GCM encryption for cfApi.token, CSRF/CSP/SameSite=Strict hardening, Stealth Mode with custom adminPath, and Ed25519-pinned fail-closed Self-Updater.',
    },
  ],
};
