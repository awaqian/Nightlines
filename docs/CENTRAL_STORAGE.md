# Penyimpanan Terpusat Opsional (Durable Object SQLite) / Optional Central Storage

## Pilihan Default & Kuota / Default Choice & Limits

- Secara default, Nightlines menggunakan **Cloudflare KV** (`wrangler.toml`) karena kompatibel penuh dengan Cloudflare Workers Free Plan, Pages, dan metode paste single-file di Dashboard.
- **Keterbatasan KV:** KV bersifat *eventually consistent* tanpa transaksi antar isolate; batas gratis 1.000 penulisan/hari dimitigasi melalui batching penulisan statistik (default 10 menit, backoff 20 menit saat mendekati kuota harian).
- **Mode Terpusat Opsional (`config/wrangler.central.toml`):** menggunakan satu **Durable Object berbasis SQLite** (`NightlinesCoordinator`, tersedia di Cloudflare Free Plan). Periksa kuota permintaan, baris baca/tulis, dan penyimpanan di [Cloudflare Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) sebelum mengaktifkannya.

## Aktivasi Manual pada Worker / Manual Activation on Workers

1. Unduh **Backup** terbaru dari panel, lalu hentikan sementara perubahan admin/trafik selama migrasi.
2. Edit `config/wrangler.central.toml`: isi `name` Worker dan `id` namespace KV yang sudah ada (placeholder tidak dapat di-deploy). Pertahankan semua `vars`, `secrets`, dan `routes` milik Anda.
3. Jalankan dengan Node.js >= 22 dan Wrangler:
   ```sh
   npx wrangler deploy --config config/wrangler.central.toml
   ```
4. Pastikan migrasi `new_sqlite_classes` dan binding `NL_COORDINATOR` aktif. Pada akses pertama, dokumen KV yang ada dibaca satu kali lalu dimigrasikan ke SQLite; panel akan menampilkan mode `central-sqlite`. Jangan ubah `NL_STATE_ID`.
5. Verifikasi login, daftar pengguna, langganan `/sub`, dan Backup sebelum membuka kembali trafik.

> **Catatan Pages:** Cloudflare Pages tidak dapat menghosting kelas Durable Object secara langsung; instalasi Pages tetap menggunakan KV.

## Batas Konsistensi / Consistency Boundaries

- Snapshot penggunaan trafik baru dihapus setelah penulisan terkonfirmasi; trafik baru selama proses tulis tetap terjaga.
- Pada mode terpusat, baca/gabung/tulis state dan batas percobaan login berjalan secara transaksional di dalam DO (konflik konfigurasi bersamaan menghasilkan HTTP `409`). Pada mode KV, operasi ini bersifat *best effort*.
- Penggunaan yang belum sempat di-flush masih berada di RAM isolate dan dapat hilang jika isolate di-evict sebelum `waitUntil` selesai.
- Saat DO aktif, DO menjadi sumber kebenaran utama (KV tidak otomatis di-mirror). Sebelum kembali ke mode KV, buat Backup baru dari mode DO lalu lakukan Restore setelah kembali ke konfigurasi KV.
- Self-updater mempertahankan binding yang sudah ada, tetapi tidak menjalankan migrasi DO awal secara otomatis. Jangan perbarui ke bundel yang tidak mengekspor `NightlinesCoordinator`.
