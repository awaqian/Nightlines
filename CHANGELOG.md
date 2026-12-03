# Changelog

Semua perubahan penting pada proyek Nightlines dicatat di berkas ini.

Format mengikuti [Keep a Changelog](https://keepachangelog.com/id/1.1.0/) dan [Semantic Versioning](https://semver.org/).

## [1.2.0] - 2026-12-03

### Ditambahkan
- **Dukungan Workers VPC Networks (`[[vpc_networks]]`):** Menambahkan jalur dial Outbound Chain melalui Cloudflare Tunnel (`env.NL_VPC.connect("host:port")`) agar server hub/VPS dapat berjalan dengan **0 port publik**.
  - `wrangler.toml`: Blok `[[vpc_networks]]` opsional (`binding = "NL_VPC"`, `remote = true`) dalam keadaan dikomentari secara default sehingga perilaku deploy standar tidak berubah.
  - `src/core/protocols.js`: Helper `hasVpcBinding`, `isVpcChainEnabled`, `parseVpcHostOverride`, dan `getVpcConnect` pada seam `deps.connect`, plus `probeOutboundEndpoint` sadar VPC. Fail-closed tanpa fallback ke egress publik saat binding hilang atau gagal, serta menolak chain `https://` karena VPC `connect()` hanya mendukung TCP plaintext.
  - `src/core/storage.js` & `src/core/worker.js`: Setting `chainViaVpc` (default `false`) dan `chainVpcHost` (default `''`), validasi ketat di `PUT/POST /api/settings` (hanya Mode +VPS, tolak `https://` saat VPC aktif), status `chainViaVpc` + `vpcBound` pada `GET /api/routes`, serta dukungan VPC pada `POST /api/test-proxyip` / `/api/tools/probe-proxy`.
  - Panel Admin (`src/ui/index.html`, `src/ui/app.js`): Toggle **Chain via VPC**, input **Host Internal VPC**, badge status binding `NL_VPC`, dan integrasi tombol **Test Koneksi Chain**.
  - Dokumentasi `README.md` (sub-bagian **Mode +VPS via VPC**) dan suite uji unit `tests/unit/test-vpc-chain.mjs`.

## [1.1.0] - 2026-12-02

### Ditambahkan
- **Toggle Mode Panel (`Mode Standalone` vs `Mode +VPS (Cloady)`):** Pemilih mode outbound di panel admin (`src/ui/index.html`, `src/ui/app.js`) yang tersimpan persisten di KV/state melalui field `outboundDeployMode` (`default: 'standalone'`).
  - **Mode Standalone:** Menyembunyikan form Cloady dan mengosongkan/menonaktifkan Outbound Chain sehingga trafik mengikuti rute standar `Direct -> ProxyIP -> NAT64`.
  - **Mode +VPS (Cloady):** Menampilkan form cepat Cloady (host `cloady.io`, username, password), tombol **Test Koneksi Chain**, serta tautan ke panduan VPS di `README.md`, dengan jalur chain aktif secara eksklusif (*primary outbound fail-closed*, tanpa fallback Direct/ProxyIP/NAT64).
- **Dokumentasi VPS & Cloady di `README.md`:** Menambahkan bagian **Mode Standalone vs Mode +VPS** dan panduan **Penggunaan di Server VPS (Step by Step)** mencakup deployment Worker, Cloady Bridge 3 mode (`docker-bridges/cloady-bridge/`), verifikasi rute (`x-nightlines-route` & `/api/routes`), alternatif Oracle AMD 1 GB Hub (`docker-bridges/oracle-amd-1gb-hub/`), troubleshooting, dan batas kuota Free Tier Cloudflare + Cloady, serta menyertakan `npm run types` pada langkah uji lokal.

## [1.0.0] - 2026-12-02

### Ditambahkan
- Rilis publik perdana **Nightlines** sebagai bundel tunggal ES Module (`worker-single-file.js`, `< 1 MiB`) untuk Cloudflare Workers & Pages (`compatibility_date = "2026-11-26"`).
- **Engine Multi-Protokol Inbound:** VLESS (WebSocket + XHTTP/SplitHTTP `stream-one` & `packet-up` dengan XMUX dan `downloadSettings` asimetris), VMess AEAD (`alterId=0`), Trojan (SHA-224), Private DoH (RFC 8484 + JSON dengan cache in-memory), dan Official Telegram Web Proxy.
- **Primary Outbound Chain (Fail-Closed):** Dukungan eksklusif `SOCKS4/4a`, `SOCKS5/5h`, dan `HTTPS CONNECT` dengan proteksi anti-bocor (nol fallback Direct/ProxyIP/NAT64 saat chain aktif) serta importer konfigurasi Clash YAML, Sing-box JSON, Xray JSON, dan URI.
- **Generator Langganan & Optimasi Gaming:** Ekspor URI, Base64, Xray JSON, Sing-box JSON, Clash/Mihomo YAML, profil ECH On/Off, split-routing direct bypass Mobile Legends (MLBB), dan WARP/AmneziaWG/WARP-on-WARP Workshop.
- **Penyimpanan & Observabilitas:** Manajemen multi-pengguna berbasis Cloudflare KV terpisah (`nl:state:v2` + `nl:counters:v2`) dengan batching flush, opsi Durable Object SQLite (`NightlinesCoordinator`), serta binding opsional Native Rate Limiting (`[[ratelimits]]`) dan Workers Analytics Engine.
- **Keamanan & Integritas Rilis:** Enkripsi `cfApi.token` at-rest (AES-256-GCM), proteksi CSRF/CSP/`SameSite=Strict`, Mode Stealth dengan `adminPath` kustom, XHTTP `packet-up` hardening, dan Self-Updater dengan pin kunci publik Ed25519 (fail-closed) + SHA-256.
- **Perkakas & CI:** Installer mandiri (`nightlines-installer.js`), Network Lab offline (`Nightlines-Network-Lab.html`), CLI pemindai endpoint WARP & penandatangan rilis (`tools/`), serta pipeline GitHub Actions CI dengan size gate 1 MiB.
