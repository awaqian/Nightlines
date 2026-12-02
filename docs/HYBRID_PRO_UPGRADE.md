# Nightlines v1.0.0 — Panduan Upgrade Hybrid / Pro (Opsional)

> **Catatan Free-Tier:** Dokumen ini **100% opsional** bagi operator yang ingin menggabungkan Nightlines Free-Tier dengan fitur Cloudflare Pro/Paid atau VPS pribadi. Instalasi standar (`wrangler.toml` KV-only) berjalan penuh di Cloudflare Free Plan tanpa memerlukan fitur berbayar di bawah ini.

## 1. Workers VPC + `cloudflared` QUIC (Zero-Port VPS Egress)

ProxyIP publik sering padat atau cepat diblokir, sedangkan membuka port publik (443/1080/8443) pada VPS membuat IP VPS rentan terhadap *active probing*.

```text
Client (VLESS XHTTP/WS)
  -> Cloudflare Edge (Nightlines Worker)
    -> Workers VPC Service Binding (internal Cloudflare backbone)
      -> cloudflared daemon di VPS (outbound-only QUIC UDP 7844 / H2 TCP 7844)
        -> Local SOCKS5/HTTPS egress (127.0.0.1:1080) -> Target Internet
```

- **Zero Inbound Ports:** Firewall VPS (`ufw` / `nftables` / Security Group) dapat menutup 100% port masuk dan hanya mengizinkan koneksi keluar ke edge Cloudflare UDP/TCP `7844`.
- **Tahan Active Probing:** Tidak ada layanan proxy yang terekspos di alamat IP publik VPS.

### Langkah Setup Ringkas

1. **Di VPS (Ubuntu/Debian):**
   - Instal `cloudflared` resmi (`https://github.com/cloudflare/cloudflared`) dan jalankan proxy egress lokal hanya pada loopback (`127.0.0.1:1080`, misalnya `dante-server`, `3proxy`, atau `gost` dengan autentikasi).
   - Buat Cloudflare Tunnel (`cloudflared tunnel create nightlines-egress`) dan jalankan dengan transport QUIC (`--protocol quic`, fallback otomatis HTTP/2):
     ```bash
     cloudflared tunnel run --protocol quic nightlines-egress
     ```
2. **Di Cloudflare Zero Trust / Workers VPC:**
   - Buat **Workers VPC Service** yang mengarah ke tunnel `nightlines-egress` pada loopback privat VPS (`127.0.0.1:1080`).
   - Pada berkas konfigurasi terpisah (misalnya `wrangler.hybrid.toml`, jangan ubah `wrangler.toml` Free-Tier), tambahkan binding VPC sesuai dokumentasi resmi Cloudflare Workers VPC Network Bindings.
3. **Integrasi:**
   - Arahkan rute egress keluar Worker melalui binding VPC ke proxy lokal VPS untuk menjaga jalur Primary Chain fail-closed tanpa mengekspos IP/port VPS ke internet publik.

## 2. Cloudflare Snippets (Validasi Edge Tanpa Kuota Worker)

Pada paket **Cloudflare Pro+**, **Cloudflare Snippets** mengeksekusi JavaScript ringan (batas 5 ms CPU, 32 KB kode) di Ruleset Engine dengan biaya 0 request Worker:

- **Validasi token `/sub/<token>` di Edge:** Menolak bot/scanner dengan `404` sebelum menyentuh Worker.
- **Pemblokiran Active Probe:** Menolak `GET /xhttp` polos atau User-Agent pemindai otomatis langsung di Ruleset Engine.

```js
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/xhttp' && request.method === 'GET') {
      return new Response('Not Found', { status: 404 });
    }
    if (url.pathname.startsWith('/sub/')) {
      const tok = url.pathname.slice(5).split('/')[0];
      if (!/^[A-Za-z0-9_-]{12,64}$/.test(tok)) {
        return new Response('Not Found', { status: 404 });
      }
    }
    return fetch(request);
  },
};
```

> Pengguna Cloudflare Free tetap terlindungi oleh Mode Stealth (`stealthMode`), `adminPath` kustom, dan Rate Limiting API (`[[ratelimits]]`) bawaan Nightlines tanpa Snippets.

## 3. Cloudflare Containers (`ctx.container`) untuk Xray-core / gRPC

Pada paket **Workers Paid ($5/bulan)**, **Cloudflare Containers** memungkinkan menjalankan image Linux (`xray-core` atau `sing-box`) yang diorkestrasi oleh Durable Object:

- Mendukung full-duplex gRPC & XHTTP native `xray-core` tanpa batas 6 koneksi simultan per invocasi V8 isolate, serta *scale-to-zero* otomatis saat idle.
- Pertahankan **Nightlines Worker Free-Tier** sebagai panel kontrol, manajemen multi-pengguna, Private DoH, dan gateway utama; jalankan Container Worker pada konfigurasi terpisah (`wrangler.containers.toml`) agar deploy Free-Tier dan bundel `< 1 MiB` tetap bersih.

## Kompatibilitas Paket / Plan Compatibility

| Fitur | Paket Cloudflare | Status di Nightlines v1.0.0 |
| --- | --- | --- |
| VLESS WS + XHTTP (`stream-one` & `packet-up`), VMess, Trojan, Private DoH | Free | Aktif di kode inti (`worker-single-file.js`) |
| Native Rate Limiting API (`[[ratelimits]]`) | Free / Paid | Opsional di `wrangler.toml` (fallback otomatis) |
| Workers Analytics Engine (`[[analytics_engine_datasets]]`) | Free (100k/hari) | Opsional di `wrangler.toml` (no-op jika mati) |
| SQLite Durable Object RPC (`NightlinesCoordinator`) | Free (SQLite) / Paid | Opsional via `config/wrangler.central.toml` |
| Workers VPC + `cloudflared` QUIC | Free / Paid (Zero Trust) | Panduan opsional (tanpa binding paksa) |
| Cloudflare Snippets | Pro+ | Panduan opsional (Ruleset Engine) |
| Cloudflare Containers (`xray-core` / gRPC) | Workers Paid ($5/bln) | Panduan opsional (konfigurasi terpisah) |
