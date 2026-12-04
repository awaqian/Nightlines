# Kebijakan Keamanan (Security Policy)

Nightlines adalah aplikasi Cloudflare Workers **self-hosted**, bukan layanan SaaS terpusat. Setiap operator bertanggung jawab penuh atas pengelolaan instance, kredensial, serta penyimpanan state (KV/Durable Objects) pada akun Cloudflare miliknya sendiri.

## Melaporkan Kerentanan

Laporkan kerentanan keamanan secara privat melalui **GitHub Security Advisories** pada repositori [`awaqian/Nightlines`](https://github.com/awaqian/Nightlines/security/advisories).

- Jangan membuka public Issue untuk kerentanan yang belum ditambal.
- Sertakan langkah reproduksi minimal dan dampak yang teramati agar investigasi dapat dilakukan secara tepat.

## Versi yang Didukung

Hanya rilis stabil terbaru yang menerima pembaruan keamanan.

| Versi | Status |
| --- | --- |
| `1.3.x` | Didukung |
| `< 1.3.x` | Tidak didukung |

## Integritas Rilis

Verifikasi pembaruan di `src/core/update-guard.js` menerapkan tiga lapis pemeriksaan:

- **Tanda tangan Ed25519 (fail-closed):** Kunci publik rilis resmi di-pin sebagai default (`DEFAULT_RELEASE_PUBLIC_KEY`). Bundel tanpa detached signature yang valid ditolak secara otomatis. Operator dapat menimpa kunci melalui variabel environment `NL_RELEASE_PUBLIC_KEY` untuk fork atau build mandiri.
- **Checksum SHA-256:** Memvalidasi keutuhan berkas bundel sebelum dipasang.
- **Proteksi downgrade:** Mencegah penurunan ke versi yang lebih lama secara tidak sengaja.

## Ringkasan Threat Model

- **Isolasi Primary Chain (fail-closed):** Outbound chain hanya menerima `SOCKS4/4a`, `SOCKS5/5h`, dan `HTTPS CONNECT` serta gagal tertutup bila chain bermasalah agar trafik tidak bocor melalui IP Worker.
- **Hardening XHTTP `packet-up`:** Pembatasan ukuran body dan buffer reorder, kuota sesi pra-auth, serta IP binding di memori untuk mencegah penyalahgunaan memori dan pembajakan sesi.
- **Proteksi Panel:** Penegakan CSRF, Content Security Policy (CSP), cookie `SameSite=Strict`, Mode Stealth, dan `adminPath` kustom.
- **Enkripsi Token at-Rest:** `cfApi.token` disimpan terenkripsi AES-256-GCM (`v1.` + Base64) di KV/DO menggunakan kunci dari `NL_CF_API_ENC_KEY` atau turunan HKDF dari `auth.secret` instance.

## Batasan yang Diketahui

- Jika `NL_CF_API_ENC_KEY` tidak diatur secara terpisah, kunci enkripsi diturunkan dari `auth.secret` yang berada pada dokumen state yang sama; ini melindungi terhadap paparan plaintext pada backup/konsol KV, namun tidak terhadap kompromi penuh seluruh storage. Untuk isolasi lebih kuat, pasang `NL_CF_API_ENC_KEY` sebagai Cloudflare Worker Secret.
- Kunci privat penandatanganan rilis tidak pernah disimpan di dalam repositori; pemelihara wajib menyimpannya secara offline di luar tree Git.
