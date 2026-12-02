# Nightlines v1.0.0

Panel proxy multi-protokol serverless (VLESS WebSocket/XHTTP, VMess AEAD, Trojan, Private DoH, dan Telegram Web Proxy) untuk Cloudflare Workers & Pages. Gratis, sumber terbuka, dan dibundel menjadi satu file ES Module di bawah 1 MiB.

*Serverless multi-protocol proxy control panel (VLESS WS/XHTTP, VMess AEAD, Trojan, Private DoH, and Official Telegram Web Proxy) for Cloudflare Workers & Pages. Free, open-source, and bundled into a single ES Module under 1 MiB.*

## Kemampuan Utama / Capabilities

- **Inbound & Langganan Multi-Protokol:**
  - **VLESS** (WebSocket dan XHTTP/SplitHTTP `stream-one` / `packet-up` dengan XMUX dan `downloadSettings` asimetris, TLS/non-TLS, Early Data, XUDP/UoT).
  - **VMess AEAD** (`alterId=0`: `auto`, `aes-128-gcm`, `chacha20-poly1305`, `none`) dengan tabel KDF ter-memoisasi.
  - **Trojan** (autentikasi SHA-224 over WebSocket).
  - **Generator Langganan:** Raw URI, Base64, Xray JSON (Fragment, XHTTP/XMUX, ECH On/Off), Sing-box JSON, Clash/Mihomo YAML (`url-test` lazy 5 menit), profil `?profile=ech-on` / `?profile=ech-off-frag` / `?profile=xhttp`, serta halaman Press Pass (`/sub/<token>`).
- **Routing & Primary Outbound Chain (Fail-Closed):**
  - Saat **Outbound Chain** diisi, 100% trafik keluar dialirkan secara eksklusif melalui chain (`SOCKS4/4a`, `SOCKS5/5h`, atau `HTTPS CONNECT` dengan TLS wajib) tanpa fallback ke Direct, ProxyIP, maupun NAT64 sehingga IP Worker tidak bocor. Mendukung impor URI, Clash YAML, Sing-box JSON, dan Xray JSON.
  - Saat Outbound Chain kosong, rute standar berjalan berurutan: `Direct -> ProxyIP -> NAT64` dengan cache jalur mati 60 detik (`caches.default`).
  - Observabilitas jalur dicatat melalui header `x-nightlines-route: direct|chain|proxyip|nat64|none` dan endpoint `GET /api/routes`.
- **Optimasi Gaming (Mobile Legends / MLBB):**
  - Prioritas ProxyIP wilayah SG/JP dengan pengurutan RTT di memori (`POST /api/test-proxyip`), opsi CloudFront fronting, `packetEncoding=xudp`, dan tuning TCP keepalive (`15–300s`).
  - Aturan split-routing direct bypass untuk domain/port in-game MLBB serta preset WARP/WireGuard (`MTU 1280`, `PersistentKeepalive 15s`, DNS `1.1.1.1`) untuk trafik UDP.
- **Penyimpanan & Platform Cloudflare Workers (`2026-11-26`):**
  - Menggunakan modul native `node:crypto`, `node:buffer`, dan `node:zlib`, propagasi `Request.signal`, serta `Smart Placement` (`mode = "smart"`).
  - Manajemen multi-pengguna berbasis Cloudflare KV terpisah (`nl:state:v2` dengan `cacheTtl: 600s` + `nl:counters:v2` dengan flush terbatch 10 menit untuk menghemat batas 1.000 tulis/hari Free Plan). Opsi Durable Object SQLite (`NightlinesCoordinator`) tersedia di [docs/CENTRAL_STORAGE.md](docs/CENTRAL_STORAGE.md).
  - Binding opsional Native Workers Rate Limiting (`[[ratelimits]]`) dan Workers Analytics Engine (`[[analytics_engine_datasets]]`) dengan fallback penuh saat tidak dikonfigurasi.
- **Keamanan & Alat Bawaan:**
  - Enkripsi `cfApi.token` at-rest (AES-256-GCM), proteksi CSRF/CSP/`SameSite=Strict`, Mode Stealth dengan `adminPath` kustom, dan Self-Updater dengan verifikasi tanda tangan Ed25519 (fail-closed) + SHA-256.
  - **Private DoH** (`/dns-query/<token>`, RFC 8484 + JSON dengan cache in-memory), **Official Telegram Web Proxy**, **WARP / AmneziaWG / WARP-on-WARP Workshop**, dan **Network Lab** (`/tools/network-lab` serta berkas offline `Nightlines-Network-Lab.html`).

## Instalasi / Installation

### Opsi 1: Cloudflare Dashboard (Single-File Paste)

1. Buka **Cloudflare Dashboard → Compute (Workers) → Create → Start with Hello World**, beri nama Worker, lalu klik **Deploy → Edit code**.
2. Ganti kode bawaan dengan isi lengkap `worker-single-file.js` lalu klik **Deploy**.
3. Buat KV Namespace di **Storage & Databases → Workers KV → Create** (misalnya `nightlines-kv`).
4. Pada Worker Anda, buka **Settings → Bindings → Add → KV namespace**, isi **Variable name** dengan `KV`, lalu pilih namespace tersebut.
5. Pastikan **Compatibility date** pada **Settings → Runtime** minimal `2026-11-26`.
6. Buka `https://<worker>.<subdomain>.workers.dev/panel` untuk membuat kata sandi admin pertama.

### Opsi 2: Wrangler CLI

Prasyarat: **Node.js >= 22** dan akun Cloudflare (`npx wrangler login`).

```bash
npm ci
npm run build

# Buat KV Namespace dan salin ID hasilnya ke wrangler.toml
npx wrangler kv namespace create KV

# Uji lokal (opsional)
npm run dev

# Deploy ke Cloudflare Workers
npx wrangler deploy
```

> Jangan simpan API token, kata sandi admin, atau kunci privat di `wrangler.toml` maupun Git. Gunakan `wrangler secret put` untuk variabel rahasia.

## Batasan Teknis / Runtime Limitations

- **Batas 1 MiB Cloudflare Workers Free Plan:** `worker-single-file.js` dijaga di bawah `1,048,576` byte dan diverifikasi otomatis oleh build serta CI. Jika melakukan obfuscation tambahan, biarkan `stringArray` dan `controlFlowFlattening` tetap `false` agar ukuran dan batas CPU 10 ms tidak terlampaui.
- **Egress TCP-Only:** `cloudflare:sockets` (`connect()`) hanya mendukung TCP keluar (DNS UDP port 53 diterjemahkan melalui DoH). Trafik UDP mentah seperti pertandingan Mobile Legends sebaiknya menggunakan aturan direct bypass atau preset WARP/WireGuard.
- **Eventual Consistency KV:** Propagasi Cloudflare KV antar PoP dapat memakan waktu hingga ~60 detik dengan batas gratis 1.000 tulis/hari. Untuk konsistensi transaksional, gunakan opsi Durable Object SQLite pada [docs/CENTRAL_STORAGE.md](docs/CENTRAL_STORAGE.md).
- **Protokol Outbound Chain:** Hanya `SOCKS4/4a`, `SOCKS5/5h`, dan `HTTPS CONNECT` yang diterima sebagai Outbound Chain. `VLESS`, `VMess`, `Trojan`, `Shadowsocks`, `HTTP` polos, `Reality`, `Hysteria2`, `TUIC`, dan `WireGuard` ditolak sebagai outbound chain (VLESS, VMess AEAD, dan Trojan tetap didukung penuh sebagai inbound).
- **Privasi Default:** `[observability] enabled = false` dan `upload_source_maps = false` aktif secara default di `wrangler.toml`.

## Build & Pengujian / Build & Testing

```bash
# Build worker-single-file.js & nightlines-installer.js
npm run build

# Validasi sintaks & tipe Wrangler
node --check worker-single-file.js
npm run types:check

# Jalankan seluruh test suite
npm run test:all
```

## Struktur Repositori / Repository Layout

| Path | Deskripsi |
| --- | --- |
| `src/` | Kode sumber modular Worker (`core/`, `installer/`, `ui/`) |
| `worker-single-file.js` | Bundel ES Module tunggal siap deploy (`< 1 MiB`) |
| `nightlines-installer.js` | Installer mandiri berbasis browser |
| `Nightlines-Network-Lab.html` | Alat diagnostik jaringan mandiri offline/browser |
| `scripts/` | Pipeline build (`build.mjs`, `build-installer.mjs`, `build-lab.mjs`) |
| `wrangler.toml` | Konfigurasi utama Cloudflare Workers (KV-only, Smart Placement) |
| `config/` | Konfigurasi tambahan (`wrangler.central.toml`, `wrangler.installer.toml`, `obfuscate-config.json`) |
| `tests/` | Pengujian unit (`tests/unit/`), e2e (`tests/e2e/`), dan fixtures |
| `tools/` | Utilitas CLI lokal (`endpoint-scan.mjs`, `gen-release-key.mjs`, `sign-release.mjs`, `subset-fonts.py`, `verify-nightlines.py`) — lihat [tools/README.md](tools/README.md) |
| `docs/` | Dokumentasi tambahan (`CENTRAL_STORAGE.md`, `HYBRID_PRO_UPGRADE.md`, `PRIVACY.md`, `CLIENT_ASSETS.md`, `legal/`) |

## Lisensi / License

Dirilis di bawah **Nightlines Open-Source Non-Commercial License** — lihat [LICENSE](LICENSE), [FONT_LICENSES.txt](docs/legal/FONT_LICENSES.txt), dan [THIRD_PARTY_NOTICES.txt](docs/legal/THIRD_PARTY_NOTICES.txt). Perangkat lunak ini 100% gratis dan dilarang diperjualbelikan.
