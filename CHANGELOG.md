# Changelog

Semua perubahan penting pada proyek Nightlines dicatat di berkas ini.

Format mengikuti [Keep a Changelog](https://keepachangelog.com/id/1.1.0/) dan [Semantic Versioning](https://semver.org/).

## [1.4.0] - 2026-12-04

### Ditambahkan (Protokol Native Baru)
- **Shadowsocks SIP003 over WebSocket (`/ss`):** Modul baru `src/core/shadowsocks.js` — AEAD `aes-128-gcm` memakai Web Crypto native plus mode `none` yang hemat CPU, plugin `v2ray-plugin;mode=websocket;tls`, diaktifkan lewat `enableShadowsocks` + `ssMethod` + `ssPath` (KV, API settings, dan panel admin).
- **Raw TCP-over-WebSocket (`/wst`):** `src/core/wstunnel.js` — terowongan TCP mentah untuk OpenSSH / HTTP Custom / klien wstunnel, aktif lewat `enableWstunnel` + `wstPath`.
- **SOCKS5-over-WebSocket (`/socks-ws`):** SOCKS5 tanpa-autentikasi di atas WebSocket untuk klien gost, path dapat diubah lewat `socksWsPath`.
- **Transport gRPC Hunk (HTTP/2 `application/grpc`):** `src/core/grpc.js` — inbound VLESS/Trojan di atas gRPC dengan `grpcServiceName` (bawaan `NightlinesTun`), dipanggil dari `src/core/worker.js` sebelum rute XHTTP.
- **Mesin Private DoH dimodularisasi + DNSTT passthrough:** `src/core/doh.js` — parser wire RFC 1035, bypass cache untuk TXT/NULL/`dnsttDomain` dengan failover multi-resolver, cache POST/GET kanonik yang menulis ulang TXID sesuai TTL DNS asli (30–300 detik), dan burst khusus `DOH_DNSTT_BURST_PER_MIN`.
- **`docker-bridges/dnstt-bridge/`:** Paket pendamping `dnstt-server` (UDP 53 → SOCKS5 loopback) berisi `README.md`, `setup.sh`, dan `docker-compose.yml`.
- **Node hybrid, AmneziaWG, dan Quota Guard:** `src/core/hybrid-nodes.js` (`externalVpsNodes`), `src/core/amneziawg.js` (`generateAmneziaWgProfile`), `src/core/quota-guard.js` (`getQuotaGuardSnapshot`, `runScheduledMaintenance`) beserta contoh Cron Trigger opsional di `wrangler.toml`.

### Diperkuat
- **Ekspor langganan Shadowsocks WS + VLESS gRPC:** `src/core/sub.js` menambah `makeShadowsocksWsUri`, `makeVlessGrpcUri`, dukungan Clash/Mihomo (`plugin: v2ray-plugin`, `network: grpc`, `grpc-opts`) dan Sing-box (`transport: grpc`), sehingga node baru langsung tersedia di URI, YAML, dan JSON.
- **CSS unslop:** `src/ui/style.css` membuang bayangan kartu berlebih (`--sh-card`) agar panel lebih bersih dan ringan.
- **Rilis & alat bantu:** `src/core/version.js` menjadi konstanta `PANEL_VERSION = '1.4.0'`; `package.json` naik ke 1.4.0 dengan skrip `build:light`, `build:assets`, `deploy:assets`, `test:hybrid`, `test:advanced`, `test:extended`, serta `scripts/build-standalone-light.mjs`, `scripts/export-static-assets.mjs`, dan `config/wrangler.assets.toml`.

### English Summary
- New native protocols on Workers: Shadowsocks SIP003 over WS (aes-128-gcm via Web Crypto + low-CPU `none`), Raw TCP-over-WS (`/wst`), SOCKS5-over-WS (`/socks-ws`), and VLESS/Trojan over HTTP/2 gRPC (Hunk).
- Private DoH extracted into `src/core/doh.js` with an RFC 1035 wire parser, automatic DNSTT passthrough (TXT/NULL/`dnsttDomain`, multi-resolver failover) and canonical wire caching with TXID rewrite honoring real TTL (30–300s).
- Added `docker-bridges/dnstt-bridge/` companion, hybrid external VPS nodes, AmneziaWG profile generator, and Quota Guard maintenance helpers.
- Subscription exports (URI, Clash/Mihomo YAML, Sing-box JSON) now cover Shadowsocks WS (`v2ray-plugin`) and VLESS gRPC; panel CSS unslopped (card shadows removed).

## [1.3.0] - 2026-12-03

### Ditambahkan / Diperkuat (Hardening P1)
- **Native Workers Rate Limiting (`[[ratelimits]]`):** Binding `RATE_LIMITER` (`limit = 10`, `period = 60`, Free-tier eligible) diaktifkan di `wrangler.toml` dan `config/wrangler.central.toml`, dengan helper `checkNativeRateLimit` yang melindungi `/api/login`, `/api/setup`, token DoH tidak valid (`/dns-query/`), dan `/sub/` (tetap fallback aman bila binding tidak tersedia).
- **Penguatan Mode Stealth & `adminPath`:** `validateAdminPath` menolak bentrok dengan `xhttpPath` serta `/favicon`; `PUT /api/settings` menolak aktivasi `stealthMode: true` dengan `adminPath === '/panel'`; `/panel` mengembalikan decoy saat `adminPath` rahasia aktif dan belum terautentikasi; endpoint TG Bridge (`?bridge=`, `/api/v1/session`) serta token DoH/Sub gagal dilindungi decoy Stealth.
- **Direct Bypass UDP Non-DNS (`udpBypassDirect`):** Setting baru (default `false`) tersambung ke generator konfigurasi Xray JSON, Sing-box JSON, dan Clash/Mihomo YAML (menjaga prioritas `blockQuic` dan isolasi DNS port 53) serta toggle UI `#s-udp-bypass-direct` dan status `GET /api/routes`.
- **Visibilitas Pin Ed25519:** Payload admin memaparkan `signaturePinned` dan `signaturePinSource` dari kunci publik rilis default (`DEFAULT_RELEASE_PUBLIC_KEY`).

### Ditambahkan / Diperkuat (Observabilitas & Ops P2)
- **Observabilitas Worker (`NL_ANALYTICS`):** Binding `[[analytics_engine_datasets]]` (`nightlines_metrics`) + kartu ringkas `#obs-summary-card` dan ringkasan `observability` di API `/api/bootstrap` & `/api/routes`.
- **Skrip & Panduan Operasional (`tools/ops/`, `docs/OPS_OBSERVABILITY_BACKUP.md`):** Pemantauan OCI + Telegram, watchdog Oracle AMD ringan, dan backup 3-2-1 terenkripsi AES-256-GCM.

### Ditambahkan / Diperkuat (Hardening P3)
- **Generator Langganan Multi-Klien yang Diperkeras:** Token langganan 192-bit (`randomStrongToken`), pencocokan `timingSafeEqualStr`, fitur cabut/pulihkan pelanggan (`action: revoke|unrevoke`) dengan rotasi token otomatis, header keamanan (`no-store`, `nosniff`, `no-referrer`, `noindex`), fallback rate limit per-IP (`bucketAttempts`), dan redaksi token pada log aktivitas.
- **Press Pass (`/sub/<token>` & `/sub/pass/<token>`) yang Diperkeras:** Kunjungan browser `/sub/<token>` hanya menampilkan kartu status tanpa UUID/sandi Trojan/URL DoH secara bawaan (`allowLegacyPressPass: false`), sementara kartu penuh diterbitkan lewat tautan sementara sekali pakai/berbatas waktu `/sub/pass/<token>` (disimpan sebagai hash SHA-256) dengan CSP ketat dan `no-store`.
- **Private DoH Pemakaian Terbatas:** `/dns-query/<token>` menolak UUID mentah, membatasi muatan streaming 4 KiB (`readBoundedBytes`), memvalidasi parameter DNS (`?dns=`, `?name=`, `?type=`), menegakkan kuota harian & burst per token (`dohDailyLimitPerToken`, bawaan 2.000/hari & 120/menit), serta menampilkan peringatan bukan untuk DNS seluruh rumah/router.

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
