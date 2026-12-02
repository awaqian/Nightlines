# Perkakas CLI Lokal / Local CLI Tools

Utilitas ini dijalankan secara lokal di mesin operator agar kunci privat WireGuard/WARP maupun kunci penandatangan rilis Ed25519 tidak pernah meninggalkan perangkat.

## 1. WARP Endpoint Scanner (`tools/endpoint-scan.mjs`)

Alat Node.js lokal — tanpa Python, tanpa hak admin, tanpa driver tambahan. Cloudflare Worker tidak menjalankan pemindaian UDP ini.

1. Pastikan **Node.js >= 22** terpasang, lalu instal dependensi satu kali di root repositori:
   ```sh
   npm ci
   ```
2. Di **WARP Workshop** pada panel Nightlines, buat atau impor akun WireGuard pribadi lalu unduh berkas `.conf` (misalnya `account.conf`). Jangan aktifkan akun yang sama di aplikasi lain saat pemindaian berlangsung.
3. Jalankan pemindai menggunakan daftar bawaan `tools/endpoints.txt`:
   ```sh
   node tools/endpoint-scan.mjs account.conf
   ```
   Atau gunakan daftar khusus dan simpan hasil ke JSON:
   ```sh
   node tools/endpoint-scan.mjs account.conf endpoints.txt endpoint-results.json
   ```
4. Impor `endpoint-results.json` di bagian **Cari Endpoint** pada WARP Workshop untuk menerapkan endpoint tercepat.

### Arti Hasil
- **Berhasil (`ok`):** respons handshake `Noise_IKpsk2` terdekripsi dan terautentikasi dengan kunci publik server WARP (bukan sekadar ping HTTP/ICMP).
- **Latensi (ms):** waktu satu handshake, bukan uji throughput atau kestabilan jangka panjang.
- **Timeout:** tidak ada respons valid dalam 2,5 detik.
- **Cakupan:** hanya IPv4 eksplisit pada rentang WARP `162.159.192/193/195/196.x` (maksimal 64 target berurutan; hentikan dengan `Ctrl+C`). Tidak berlaku untuk MASQUE.
- **Privasi:** JSON hasil tidak memuat kunci privat atau token; hapus `account.conf` setelah selesai.

## 2. Perkakas Python Build & Verifikasi

- **`tools/subset-fonts.py`** *(Python 3.12+ + `fonttools[woff]`)*: Menjalankan subset empat berkas WOFF2 (JetBrains Mono & Vazirmatn Regular/Bold) dalam satu proses dengan cache SHA-256 di `.arena/fonts/.cache.json`. Dipanggil otomatis oleh `scripts/build.mjs`.
- **`tools/verify-nightlines.py`** *(Python 3.12+ stdlib-only)*: Memverifikasi `wrangler*.toml` (`compatibility_date >= 2026-11-26`, KV-only, `upload_source_maps = false`, tanpa secret), memeriksa batas `< 1 MiB` dan `worker-configuration.d.ts`, memindai 0 karakter Persia/Arab, serta memvalidasi seluruh URI & konfigurasi langganan dari `src/core/sub.js`.
  ```sh
  python3 tools/verify-nightlines.py
  # atau
  npm run test:python
  ```

## 3. Penandatanganan Rilis Ed25519 (Offline)

**Kunci privat Ed25519 tidak boleh di-commit ke Git, disimpan di KV, atau dimasukkan ke `wrangler.toml`.**

1. **Buat pasangan kunci Ed25519 di luar repositori:**
   ```sh
   node tools/gen-release-key.mjs ~/.nightlines-keys/ed25519-private.pem
   ```
   Skrip menolak menulis di dalam folder repositori, mengatur izin `0600`, dan mencetak kunci publik RAW 32-byte Base64.

2. **Tanda tangani bundel rilis (menghasilkan `.sha256` & `.sig`):**
   ```sh
   node tools/sign-release.mjs worker-single-file.js ~/.nightlines-keys/ed25519-private.pem
   ```
   Unggah `worker-single-file.js`, `worker-single-file.js.sha256`, dan `worker-single-file.js.sig` sebagai aset GitHub Release.

3. **Pin kunci publik pada Worker (fail-closed):**
   - **Runtime (disarankan):** pasang variabel/secret `NL_RELEASE_PUBLIC_KEY` via Cloudflare Dashboard atau `npx wrangler secret put NL_RELEASE_PUBLIC_KEY`.
   - **Build-time (fork / deploy mandiri):** perbarui konstanta `DEFAULT_RELEASE_PUBLIC_KEY` di `src/core/update-guard.js` lalu jalankan `npm run build` (`NL_RELEASE_PUBLIC_KEY` selalu memprioritaskan runtime override).
