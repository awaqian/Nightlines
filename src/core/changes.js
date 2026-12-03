export const INSTALLED_CHANGES = {
  version: '1.3.0',
  edition: '1.3.0',
  items: [
    {
      id: 'Binding Native Workers Rate Limiting ([[ratelimits]]) aktif secara default beserta helper checkNativeRateLimit umum untuk melindungi /api/login, /api/setup, token DoH (/dns-query/), dan /sub/ (fallback otomatis ke DO/memori bila binding tidak ada).',
      en: 'Enabled Native Workers Rate Limiting ([[ratelimits]]) by default with generalized checkNativeRateLimit protecting /api/login, /api/setup, DoH tokens (/dns-query/), and /sub/ (automatic DO/memory fallback when unbound).',
    },
    {
      id: 'Penguatan Mode Stealth & validasi adminPath: menolak bentrok adminPath dengan rute XHTTP serta /favicon, menolak aktivasi stealthMode dengan adminPath "/panel", memblokir /panel saat adminPath rahasia aktif, dan mengembalikan decoy pada probing TG Bridge/DoH/Sub.',
      en: 'Hardened Stealth Mode and adminPath validation: prevents collisions with XHTTP routes and /favicon, rejects stealthMode with default "/panel" adminPath, blocks unauthenticated /panel when a secret adminPath is set, and serves decoys on TG Bridge/DoH/Sub probes.',
    },
    {
      id: 'Penambahan opsi udpBypassDirect (default nonaktif) beserta toggle panel untuk merutekan trafik UDP non-DNS langsung ke DIRECT di konfigurasi Xray, Sing-box, dan Clash/Mihomo tanpa melewati blockQuic.',
      en: 'Added udpBypassDirect option (default off) with a panel toggle to route non-DNS UDP traffic directly to DIRECT in Xray, Sing-box, and Clash/Mihomo configs while preserving blockQuic precedence.',
    },
    {
      id: 'Memaparkan status udpBypassDirect pada GET /api/routes serta status pin tanda tangan Ed25519 (signaturePinned, signaturePinSource) pada payload admin.',
      en: 'Exposed udpBypassDirect in GET /api/routes and Ed25519 release key pinning status (signaturePinned, signaturePinSource) in the admin payload.',
    },
    {
      id: 'P3 — Generator langganan multi-klien yang diperkeras (token acak 192-bit, perbandingan constant-time, pencabutan pengguna + rotasi token, header no-store/nosniff/no-referrer/noindex, dan redaksi log token).',
      en: 'P3 — Hardened multi-client subscription generator (192-bit random tokens, constant-time token lookup, subscriber revocation + token rotation, no-store/nosniff/no-referrer/noindex headers, and log token redaction).',
    },
    {
      id: 'P3 — Press Pass diperkeras: halaman peramban /sub/<token> hanya menampilkan ringkasan status secara bawaan dan kartu penuh diberikan lewat tautan sementara sekali pakai /sub/pass/<token> (hash SHA-256, TTL, batas pakai, CSP).',
      en: 'P3 — Hardened Press Pass: browser /sub/<token> renders a status-only card by default while full node credentials are issued via expiring one-time /sub/pass/<token> links (SHA-256 hashed, TTL, max uses, CSP).',
    },
    {
      id: 'P3 — Private DoH pemakaian terbatas: menolak UUID mentah, batas ukuran streaming 4 KiB, kuota harian/burst per token (dohDailyLimitPerToken), dan peringatan bukan DNS seluruh rumah/router.',
      en: 'P3 — Limited-use Private DoH: rejects raw UUID tokens, enforces 4 KiB streaming body bounds, applies per-token daily/burst quotas (dohDailyLimitPerToken), and warns against whole-home/router DNS use.',
    },
  ],
};
