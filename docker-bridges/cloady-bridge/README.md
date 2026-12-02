# Nightlines + Cloady.io Docker Bridge

Paket Docker siap pakai untuk menghubungkan **Cloudflare (Nightlines v1.0.0)** ke **Cloady.io** dengan jejak RAM ultra-ringan agar aman di **Cloady Free Tier** (`0.5 vCPU`, `1 GB RAM`, `5 GB SSD`, batas `360 GB-jam/bln`, `4 CPU-jam/bln`, `10 GB trafik/bln`).

## Pilihan Region Cloady Terbaik (SEA / Indonesia)

Pilih **`jpn1` (Japan)** atau **`ind1` (India)** saat membuat aplikasi baru di Cloady agar latensi dari Asia Tenggara paling rendah.

## 3 Mode Penghubung yang Tersedia

### Mode 1: `docker-compose.yml` (Rekomendasi Utama — Zero-Port via Cloudflare Tunnel / Workers VPC)

- **Arsitektur:** `Client (IPv4/IPv6) -> Nightlines Worker -> Workers VPC -> cloudflared (QUIC/H2) -> egress:1080 (GOST SOCKS5) -> Internet`
- **Keunggulan:** Tidak ada satu pun port publik terbuka di Cloady (`expose` internal saja), kebal active probing, dan selaras dengan `docs/HYBRID_PRO_UPGRADE.md` di Nightlines.
- **Cara Deploy:**
  1. Buat Tunnel di **Cloudflare Zero Trust -> Networks -> Tunnels**, salin tokennya.
  2. Drag-and-drop folder ini (atau hubungkan via GitHub) ke Cloady.
  3. Isi `PROXY_USER`, `PROXY_PASS`, dan `CLOUDFLARE_TUNNEL_TOKEN` di **Settings -> Environment** lalu klik **Deploy**.
  4. Buat **Workers VPC Service** yang mengarah ke tunnel tersebut pada target internal `egress:1080`.

### Mode 2: `compose.direct-chain.yml` (Paling Simpel — 100% Free Tier, Langsung ke Nightlines `chainProxy`)

- **Arsitektur:** `Client (IPv4/IPv6) -> Nightlines Worker -> Outbound IPv6 -> Cloady Raw TCP :1080 (GOST SOCKS5) -> Internet`
- **Keunggulan:** Tidak butuh Zero Trust / Workers VPC. Karena Cloady mempublikasikan raw TCP lewat IPv6 (record `AAAA` pada `*.cloady.io`) dan `cloudflare:sockets` mendukung outbound IPv6, klien IPv4 tetap tersambung normal melalui Cloudflare Edge.
- **Cara Deploy:**
  1. Ganti nama `compose.direct-chain.yml` menjadi `docker-compose.yml` (atau arahkan `CLOADY_COMPOSE_PATH` ke `compose.direct-chain.yml`).
  2. Isi `PROXY_USER` dan `PROXY_PASS` di **Settings -> Environment** lalu **Deploy**.
  3. Di **Nightlines Panel -> Outbound Chain**, masukkan:
     `socks5h://PROXY_USER:PROXY_PASS@<nama-app-anda>.cloady.io:1080`
     (atau pakai alamat IPv6 dari halaman app Cloady: `socks5://PROXY_USER:PROXY_PASS@[IPv6]:1080`).

### Mode 3: `compose.hybrid-singbox.yml` (Opsional — Sing-box di Balik Cloudflare CDN)

- Menjalankan `sing-box` port `8080` (VLESS WebSocket) untuk dipasangkan Custom Domain di Cloudflare (Proxied / Orange Cloud) serta port `443/udp` (IPv6) jika ingin menambahkan node Hysteria2 secara terpisah di konfigurasi Clash/Sing-box.

## Tips Menghemat Kuota Free Tier Cloady

- **Batas 360 GB-jam RAM/bln:** Rata-rata RAM 24/7 harus di bawah ~490 MB. Paket `gogost/gost` + `cloudflared` hanya memakai ~50-75 MB RAM aktual, jadi aman berjalan sebulan penuh.
- **Batas 10 GB trafik/bln (Free Tier):** Jangan alirkan streaming 4K atau unduhan besar harian lewat Cloady Free Tier. Gunakan Cloady sebagai exit IP bersih / jalur khusus, sementara trafik gaming (MLBB) tetap memakai aturan **direct bypass** atau **WARP/AmneziaWG** di Nightlines.
- **Idle pause 7 hari:** Aplikasi Free Tier akan di-pause otomatis jika tidak ada trafik selama 7 hari; pemakaian rutin atau healthcheck ringan mencegah pause.
