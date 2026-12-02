# Nightlines All-in-One Hub (Oracle Cloud AMD 1 GB RAM)

Paket ini menggabungkan **Cloudflare Tunnel (`cloudflared`)** untuk Nightlines **+ VLESS + REALITY (TCP)** **+ Hysteria2 (UDP)** di dalam **2 container ringan saja** (`sing-box` + `cloudflared`) agar nyaman berjalan di **Oracle Cloud `VM.Standard.E2.1.Micro` (1 GB RAM)**.

## Kenapa Desain Ini Ideal untuk Oracle AMD 1 GB

- **1 Binary untuk 3 Fungsi (`sing-box`):** `sing-box` menangani **SOCKS5 lokal (`127.0.0.1:1080`)** untuk `cloudflared`, **VLESS + REALITY (`443/tcp`)**, dan **Hysteria2 (`443/udp`)** sekaligus (~30–50 MB RAM) tanpa perlu container `gost` atau `xray` terpisah.
- **`network_mode: host`:** Menghapus overhead NAT Docker pada trafik UDP Hysteria2 dan menjaga `127.0.0.1:1080` tetap privat hanya untuk `cloudflared`.
- **Swap 1 GB + `GOMEMLIMIT=256MiB`:** Mencegah OOM saat `docker pull` atau pemakaian puncak.
- **Tuning BBR, Buffer UDP & Firewall Oracle:** `setup.sh` mengaktifkan TCP BBR, buffer UDP 4 MB, serta menyisipkan aturan `iptables` di baris teratas (`INPUT 1`) dan menyimpannya lewat `netfilter-persistent` agar tidak terblokir aturan bawaan image Oracle Ubuntu/Debian.

## Cara Pakai Cepat

1. Di **Oracle Cloud Console -> Networking -> Virtual Cloud Networks -> Security Lists**, tambahkan Ingress Rules untuk:
   - Source `0.0.0.0/0`, Protocol **TCP**, Destination Port **443**
   - Source `0.0.0.0/0`, Protocol **UDP**, Destination Port **443**
2. Upload/ekstrak folder ini ke VM Oracle Anda (misalnya `/opt/nightlines-hub`), lalu jalankan:
   ```bash
   sudo bash setup.sh
   ```
3. Masukkan `CLOUDFLARE_TUNNEL_TOKEN` jika ingin menghubungkan ke **Nightlines Worker** (atau kosongkan dulu jika hanya ingin pakai VLESS + REALITY dan Hysteria2 langsung).
4. Script akan mencetak **VLESS + REALITY URI**, **Hysteria2 URI**, dan kredensial **SOCKS5 `127.0.0.1:1080`** siap pakai.
