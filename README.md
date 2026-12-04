# Nightlines v1.4.0

Panel proxy multi-protokol serverless (VLESS WebSocket/XHTTP, VMess AEAD, Trojan, Private DoH, dan Telegram Web Proxy) untuk Cloudflare Workers & Pages. Gratis, sumber terbuka, dan dibundel menjadi satu file ES Module di bawah 1 MiB.

*Serverless multi-protocol proxy control panel (VLESS WS/XHTTP, VMess AEAD, Trojan, Private DoH, and Official Telegram Web Proxy) for Cloudflare Workers & Pages. Free, open-source, and bundled into a single ES Module under 1 MiB.*

## Kemampuan Utama / Capabilities

- **Inbound & Langganan Multi-Protokol:**
  - **VLESS** (WebSocket dan XHTTP/SplitHTTP `stream-one` / `packet-up` dengan XMUX dan `downloadSettings` asimetris, TLS/non-TLS, Early Data, XUDP/UoT).
  - **VMess AEAD** (`alterId=0`: `auto`, `aes-128-gcm`, `chacha20-poly1305`, `none`) dengan tabel KDF ter-memoisasi.
  - **Trojan** (autentikasi SHA-224 over WebSocket).
  - **Generator Langganan:** Raw URI, Base64, Xray JSON (Fragment, XHTTP/XMUX, ECH On/Off, `udpBypassDirect`), Sing-box JSON, Clash/Mihomo YAML (`url-test` lazy 5 menit), profil `?profile=ech-on` / `?profile=ech-off-frag` / `?profile=xhttp`, status-only `/sub/<token>`, serta **Press Pass sementara sekali pakai** (`/sub/pass/<token>`).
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
  - **Private DoH Pemakaian Terbatas** (`/dns-query/<token>`, RFC 8484 + JSON dengan cache in-memory, batas 4 KiB, serta kuota harian/burst per token — khusus 1–2 klien/Remote DNS, bukan DNS seluruh rumah/router), **Official Telegram Web Proxy**, **WARP / AmneziaWG / WARP-on-WARP Workshop**, dan **Network Lab** (`/tools/network-lab` serta berkas offline `Nightlines-Network-Lab.html`).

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

## Mode Standalone vs Mode +VPS

Nightlines v1.4.0 mendukung dua mode operasi outbound yang dapat diganti langsung dari panel admin (`/panel` → kartu **Outbound: ProxyIP, NAT64 & Chain**):

| Aspek | Mode Standalone (Default) | Mode +VPS (Cloady / VPS) |
| --- | --- | --- |
| **Status Outbound Chain** | Kosong / nonaktif | Aktif (`socks5h://`, `socks5://`, `socks4a://`, `socks4://`, atau `https://`) |
| **Urutan Rute Worker** | `Direct -> ProxyIP -> NAT64` | **Chain Only (Fail-Closed)** — 100% lewat chain, **0 fallback** ke Direct/ProxyIP/NAT64 |
| **Header `x-nightlines-route`** | `direct`, `proxyip`, atau `nat64` | `chain` (atau `none` bila chain gagal) |
| **Kebutuhan Server Tambahan** | Tidak ada (100% Cloudflare Workers) | Perlu container Cloady Bridge atau VPS (misalnya Oracle AMD 1 GB) |
| **Kapan Dipakai** | Setup cepat tanpa biaya/server luar, atau saat ProxyIP masih lancar | Saat ProxyIP publik padat/terblokir, butuh IP keluar bersih dari VPS/Cloady, atau koneksi zero-port Tunnel |

- Di **Mode Standalone**, form konfigurasi Cloady disembunyikan agar panel tetap ringkas dan Outbound Chain dikosongkan otomatis saat disimpan.
- Di **Mode +VPS (Cloady)**, panel menampilkan form **Host Cloady** (`<app-anda>.cloady.io:1080`), **Username**, **Password**, tombol **Test Koneksi Chain**, serta importer Clash YAML / Sing-box JSON / Xray JSON / URI.

## Penggunaan di Server VPS (Step by Step)

Panduan ini menjelaskan cara menghubungkan Nightlines Worker ke server pendamping (**Cloady.io** atau **VPS Ubuntu/Oracle Cloud**) dari nol untuk pemula.

### Prasyarat

- Akun **Cloudflare** (Free Plan sudah cukup).
- Akun **Cloady.io** (Free Tier) **atau** VPS Linux (**Ubuntu 22.04 / 24.04**) dengan **Docker** dan **Docker Compose** (`docker compose`).
- Domain sendiri *(opsional — hanya diperlukan untuk Custom Domain / Mode Hybrid Sing-box di balik Cloudflare CDN)*.
- **Node.js >= 22** di komputer lokal bila memakai Wrangler CLI.

### Langkah 1 — Deploy Worker Standalone & Verifikasi `/panel`

Mulai dengan memastikan Worker Nightlines berjalan normal dalam **Mode Standalone** terlebih dahulu:

```bash
git clone https://github.com/awaqian/Nightlines.git
cd Nightlines
npm ci
npm run build
npx wrangler login
npx wrangler kv namespace create KV
```

Salin `id` namespace KV hasil perintah di atas ke `wrangler.toml`, lalu deploy dan uji kesehatan Worker:

```bash
npx wrangler deploy
curl -fsS https://<worker>.<subdomain>.workers.dev/health
```

*(Jika tidak memakai CLI, Anda juga dapat menempel isi `worker-single-file.js` langsung lewat Cloudflare Dashboard sesuai [Opsi 1](#opsi-1-cloudflare-dashboard-single-file-paste).)*

Buka `https://<worker>.<subdomain>.workers.dev/panel`, buat kata sandi admin pertama, masuk ke panel, dan pastikan mode awal berada di **Mode Standalone**.

### Langkah 2 — Deploy Cloady Bridge (`docker-bridges/cloady-bridge/`)

Paket Docker siap pakai tersedia di [`docker-bridges/cloady-bridge/`](docker-bridges/cloady-bridge/README.md). Saat membuat app di Cloady, pilih region **`jpn1` (Japan)** atau **`ind1` (India)** untuk latensi terendah dari Indonesia/SEA.

Siapkan variabel environment berikut (lihat [`docker-bridges/cloady-bridge/.env.example`](docker-bridges/cloady-bridge/.env.example)):

```bash
PROXY_USER=nl_bridge_user
PROXY_PASS=GANTI_DENGAN_PASSWORD_ACAK_YANG_KUAT
# Wajib diisi hanya untuk Mode 1 (Zero-Port Tunnel):
CLOUDFLARE_TUNNEL_TOKEN=GANTI_DENGAN_TOKEN_CLOUDFLARE_TUNNEL
CLOUDFLARED_PROTOCOL=auto
```

Pilih salah satu dari 3 mode Cloady berikut:

1. **Mode 2 — Direct Chain IPv6 (`compose.direct-chain.yml`, Paling Simpel & 100% Free Tier):**
   - Tidak memerlukan Zero Trust / Workers VPC. Cloady mempublikasikan port `1080/tcp` lewat record IPv6 (`AAAA` pada `*.cloady.io`) dan Cloudflare Workers (`cloudflare:sockets`) mendukung koneksi keluar IPv6.
   - Di dashboard Cloady, set `CLOADY_COMPOSE_PATH=compose.direct-chain.yml` (atau salin menjadi `docker-compose.yml` sebelum upload):
     ```bash
     cd docker-bridges/cloady-bridge
     cp compose.direct-chain.yml docker-compose.yml
     ```
   - Isi `PROXY_USER` dan `PROXY_PASS` di **Cloady → Settings → Environment**, lalu klik **Deploy**.
2. **Mode 1 — Zero-Port Tunnel / Workers VPC (`docker-compose.yml`, Rekomendasi Keamanan):**
   - Menjalankan `gogost/gost` pada port internal `egress:1080` (`expose` internal saja, **0 port publik**) dan `cloudflare/cloudflared`.
   - Buat Tunnel di **Cloudflare Zero Trust → Networks → Tunnels**, salin tokennya ke `CLOUDFLARE_TUNNEL_TOKEN`, isi `PROXY_USER` dan `PROXY_PASS`, lalu **Deploy** folder `docker-bridges/cloady-bridge/`.
   - Hubungkan Worker melalui **Workers VPC Network** (`[[vpc_networks]]` di `wrangler.toml`, bukan VPC Services) ke `tunnel_id` tersebut dan ikuti panduan [Mode +VPS via VPC](#mode-vps-via-vpc-tunnel-saja-0-port-publik) di bawah.
3. **Mode 3 — Hybrid Sing-box (`compose.hybrid-singbox.yml`, Opsional):**
   - Menjalankan `ghcr.io/sagernet/sing-box:latest` pada port `8080` (VLESS WebSocket path `/nl-ws-edge`) dan `443/udp` (IPv6).
   - Sebelum deploy, edit [`docker-bridges/cloady-bridge/sing-box/config.json`](docker-bridges/cloady-bridge/sing-box/config.json) dan ganti `REPLACE_WITH_YOUR_UUID` dengan UUID Anda, lalu pasangkan Custom Domain Proxied (Orange Cloud) di Cloudflare ke port `8080`.

### Langkah 3 — Sambungkan ke Panel Nightlines

1. Buka panel admin `https://<worker>.<subdomain>.workers.dev/panel`.
2. Masuk ke bagian **Outbound: ProxyIP, NAT64 & Chain**, lalu klik tombol **Mode +VPS (Cloady)**.
3. Isi kolom Cloady yang muncul:
   - **Host Cloady:** `<nama-app-anda>.cloady.io:1080` (atau `[IPv6-Cloady]:1080`)
   - **Username:** nilai `PROXY_USER`
   - **Password:** nilai `PROXY_PASS`
   - *(Atau tempel URI lengkap `socks5h://PROXY_USER:PROXY_PASS@<nama-app-anda>.cloady.io:1080` di kolom Outbound Chain, atau impor JSON/YAML lewat panel Impor Config.)*
4. Klik **Test Koneksi Chain** untuk memverifikasi konektivitas dari Cloudflare Worker ke Cloady (`Chain OK`).
5. Klik **Simpan Pengaturan** agar konfigurasi tersimpan ke Cloudflare KV. Saat **Mode +VPS (Cloady)** aktif dan Chain terisi, seluruh trafik Worker berjalan **fail-closed** (`Chain Only`) tanpa fallback ke `Direct`, `ProxyIP`, maupun `NAT64`.

### Langkah 4 — Verifikasi Rute (`x-nightlines-route` & `/api/routes`)

1. Di panel admin, perhatikan kotak telemetri di bawah Outbound Chain (`x-nightlines-route: direct ... · chain ... · proxyip ... · nat64 ...`). Setelah ada trafik klien, nilai `chain` akan bertambah dan status terakhir menampilkan `chain [primary]`.
2. Anda juga dapat memverifikasi lewat terminal menggunakan cookie sesi admin yang aktif:

```bash
# Login dan simpan cookie sesi admin ke /tmp/nl-cookies.txt
curl -fsS -c /tmp/nl-cookies.txt -H "Content-Type: application/json" \
  -d '{"password":"PASSWORD_ADMIN_ANDA"}' \
  https://<worker>.<subdomain>.workers.dev/api/login

# Periksa rencana rute aktif (Mode +VPS harus menampilkan chainMode: "primary" dan order: ["chain"])
curl -fsS -b /tmp/nl-cookies.txt \
  https://<worker>.<subdomain>.workers.dev/api/routes

# Bersihkan file cookie sementara
rm -f /tmp/nl-cookies.txt
```

Header respons HTTP/tunnel yang melewati jalur chain juga menyertakan `x-nightlines-route: chain` dan `x-nightlines-chain-mode: primary`.

### Mode +VPS via VPC (Tunnel Saja, 0 Port Publik)

Untuk menjalankan **Mode +VPS** tanpa membuka port publik `1080` di firewall server (semua dial SOCKS Worker melewati **Cloudflare Tunnel** via **Workers VPC Networks**, `env.NL_VPC.connect("host:port")`):

1. **Siapkan Cloudflare Tunnel:** pastikan `cloudflared` di VPS/container terhubung ke tunnel Cloudflare Zero Trust Anda (mis. status *Healthy*).
2. **Buat Hostname Route + Ingress TCP `cloudflared`:** di Cloudflare Zero Trust (atau konfigurasi ingress tunnel), arahkan hostname internal (mis. `nightlines-hub.internal`) ke layanan SOCKS lokal `tcp://127.0.0.1:1080` (atau `tcp://egress:1080` di Docker).
3. **Tambahkan Binding `[[vpc_networks]]` di `wrangler.toml`:** buka komentar blok `[[vpc_networks]]` di `wrangler.toml` dan isi `tunnel_id` dengan UUID Cloudflare Tunnel Anda (`remote = true`), atau pakai `network_id = "cf1:network"` untuk Cloudflare Mesh:
   ```toml
   [[vpc_networks]]
   binding = "NL_VPC"
   tunnel_id = "<UUID_CLOUDFLARE_TUNNEL_ANDA>"
   remote = true
   ```
   *(Catatan: binding merupakan bagian dari metadata versi Worker — bila deploy lewat API atau Dashboard, pastikan binding `NL_VPC` juga terpasang pada Worker.)*
4. **Deploy Worker:** jalankan `npm run build && npx wrangler deploy` setelah blok `[[vpc_networks]]` aktif.
5. **Aktifkan Toggle VPC di Panel:** buka `/panel` → **Mode +VPS (Cloady)**, isi kredensial SOCKS5/SOCKS4 (`socks5h://...`), centang **Chain via VPC (tunnel saja, 0 port publik)**, lalu isi **Host Internal VPC** (mis. `nightlines-hub.internal` atau `nightlines-hub.internal:1080`), dan pastikan badge menampilkan **`VPC: TERIKAT (NL_VPC)`**. Klik **Simpan Pengaturan**.
6. **Test Koneksi Chain:** klik **Test Koneksi Chain** (atau `TEST`) untuk memastikan Worker dapat melakukan handshake SOCKS melalui tunnel VPC (`viaVpc: true`).
7. **Tutup Port Publik `1080`:** setelah koneksi VPC terverifikasi berhasil, hapus aturan firewall publik port `1080` (`ufw`/`iptables`/Security List) dan pastikan `sing-box`/`gost` hanya listen di `127.0.0.1:1080` (atau jaringan internal Docker) sehingga **0 port proxy publik** terbuka.

**Batasan Penting Mode VPC:**
- **Hanya TCP Plaintext (SOCKS4/4a/5/5h):** `env.NL_VPC.connect("host:port")` hanya mendukung TCP plaintext. Chain `https://` (yang membutuhkan TLS) **ditolak eksplisit** saat mode VPC aktif.
- **Fail-Closed Tanpa Fallback Publik:** bila mode VPC aktif tetapi binding `NL_VPC` tidak terpasang atau dial gagal, koneksi langsung gagal secara eksplisit — Nightlines **tidak pernah** melakukan fallback ke egress publik.
- **Role Akun Cloudflare:** diperlukan role **Connectivity Directory Admin** untuk membuat binding langsung ke `tunnel_id` (atau **Connectivity Directory Bind** untuk memakai binding yang sudah ada).

### Langkah 5 — Alternatif Oracle Cloud AMD 1 GB Hub (`docker-bridges/oracle-amd-1gb-hub/`)

Jika Anda memakai VPS **Oracle Cloud `VM.Standard.E2.1.Micro` (1 GB RAM, Ubuntu 22.04/24.04)** sebagai alternatif Cloady:

1. Di **Oracle Cloud Console → Networking → Virtual Cloud Networks → Security Lists**, tambahkan **Ingress Rules**:
   - Source `0.0.0.0/0`, Protocol **TCP**, Destination Port **443**
   - Source `0.0.0.0/0`, Protocol **UDP**, Destination Port **443**
2. Salin folder `docker-bridges/oracle-amd-1gb-hub/` ke server (misalnya `/opt/nightlines-hub`), lalu jalankan skrip setup:

```bash
cd /opt/nightlines-hub
sudo bash setup.sh
```

Script `setup.sh` akan otomatis menyiapkan swap 1 GB, mengaktifkan TCP BBR dan buffer UDP 4 MB, menginstal Docker + Compose jika belum ada, membuka port `443/tcp` dan `443/udp` di `ufw`/`iptables`, serta menjalankan `sing-box` (SOCKS5 lokal `127.0.0.1:1080`, VLESS + REALITY `443/tcp`, Hysteria2 `443/udp`) + `cloudflared` (bila `CLOUDFLARE_TUNNEL_TOKEN` diisi). Setelah selesai, cek container dan penggunaan RAM:

```bash
free -m && docker stats --no-stream
```

### Langkah 6 — Troubleshooting Umum & Batas Kuota Free Tier

**Troubleshooting Umum:**

- **Test Koneksi Chain gagal / timeout:** pastikan `PROXY_USER` dan `PROXY_PASS` di panel sama persis dengan environment Cloady, pastikan `CLOADY_COMPOSE_PATH=compose.direct-chain.yml` sudah aktif untuk Mode 2, dan pastikan aplikasi Cloady tidak sedang dalam status *paused*.
- **Error protokol ditolak saat simpan:** Outbound Chain Worker hanya menerima `socks4://`, `socks4a://`, `socks5://`, `socks5h://`, dan `https://`. Protokol seperti `vless://`, `vmess://`, `trojan://`, `ss://`, atau `http://` polos sengaja ditolak demi keamanan dan kompatibilitas Workers.
- **Oracle Cloud port 443 tidak bisa diakses:** pastikan Ingress Rule TCP `443` dan UDP `443` sudah dibuka di VCN Security List Oracle Console dan jalankan `sudo iptables -L INPUT -n --line-numbers` untuk memastikan aturan `ACCEPT` port 443 berada di atas aturan `REJECT` bawaan Oracle.
- **Ping game Mobile Legends (MLBB) tinggi:** Worker Cloudflare hanya mendukung egress TCP (`cloudflare:sockets`). Aktifkan **Preset Gaming MLBB** dan **Direct Bypass MLBB** di panel (atau gunakan WARP/AmneziaWG) agar trafik UDP in-game MLBB keluar langsung tanpa melewati Worker maupun kuota Cloady.

**Batas Kuota Free Tier (Perhatian Operasional):**

| Layanan | Batas Kuota Free Tier | Catatan Praktis |
| --- | --- | --- |
| **Cloady.io Free Tier** | **0.5 vCPU**, **1 GB RAM**, **5 GB SSD**, **360 GB-jam RAM/bln**, **4 CPU-jam/bln**, **10 GB trafik/bln**, **idle pause 7 hari** tanpa trafik | Untuk aktif 24/7, rata-rata RAM harus `< 490 MB` (`gost` + `cloudflared` hanya ~50–75 MB). Jangan alirkan unduhan besar / video 4K harian lewat Cloady agar kuota 10 GB/bln tidak habis, dan lakukan pemakaian/uji berkala agar tidak terkena *idle pause* 7 hari. |
| **Cloudflare Workers Free** | **100.000 request/hari**, **10 ms CPU/request**, **100.000 KV reads/hari**, **1.000 KV writes/hari**, bundel **< 1 MiB** (`1.048.576` B), egress **TCP-only** | Nightlines melakukan batching flush counter KV tiap 10 menit dan caching `cacheTtl: 600s` agar aman di batas 1.000 KV writes/hari. Egress Worker hanya TCP (`cloudflare:sockets`); UDP game dialirkan via direct bypass atau WARP/Hysteria2 di VPS. |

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
npm run types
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
