# Kebijakan Privasi & Matriks Data (Privacy Policy)

Nightlines adalah Cloudflare Worker **self-hosted**, bukan layanan SaaS terpusat. Operator (pemilik instance) mengendalikan sepenuhnya deployment, konfigurasi, penyimpanan data, serta log pada akun Cloudflare miliknya sendiri. Pengembang Nightlines tidak menerima, mengumpulkan, atau menyimpan data trafik dari instance milik operator.

## Matriks Data

| Jenis Data | Sumber / Mekanisme | Tujuan | Penyimpanan & Retensi |
| --- | --- | --- | --- |
| IP klien & metadata geo (`cf-connecting-ip`, `x-real-ip`, `x-forwarded-for`, `country`, `city`, `region`, `ASN`) | `extractClientInfo` di `src/core/worker.js` | Routing dan tampilan informasi pada panel | Diproses per request; tidak dikirim ke pihak ketiga oleh panel |
| Log operasional KV | Penyimpanan Cloudflare KV instance | Pemantauan operasional panel | Dibatasi hingga **40 entri** terbaru |
| Riwayat penggunaan (`usageHistory`) | Penyimpanan state instance | Pencatatan statistik penggunaan harian | Disimpan per hari, dipangkas otomatis ke **30 hari terakhir** pada setiap commit state (`src/core/state-commit.js`) |
| Telemetri rute (`nightlines_route`) | `stdout` Cloudflare Workers | Diagnostik dan observabilitas rute | Mencatat **host tujuan** ke `stdout` Workers; retensi mengikuti konfigurasi logging Cloudflare operator |
| Metrik Analytics Engine | Cloudflare Analytics Engine (**opsional**, **default OFF**) | Observabilitas trafik opsional | Hanya aktif jika dikonfigurasi operator; datapoint berisi `route`, `target`, dan jumlah `byte` **tanpa identitas pengguna atau alamat IP** |
| IP binding sesi XHTTP | Memori Worker (*in-memory*) | Mencegah pembajakan sesi XHTTP | Hanya **in-memory** (tidak ditulis ke storage persisten), dengan TTL **10 detik** untuk sesi pra-auth dan **300 detik** untuk sesi terautentikasi |

## Prinsip Privasi

- **Tanpa pelacakan iklan:** Nightlines tidak menyertakan skrip pelacakan iklan atau analitik pemasaran.
- **Tanpa pihak ketiga:** Instance tidak mengirim data trafik ke server pihak ketiga di luar infrastruktur yang dipilih operator.
- **Catatan infrastruktur Cloudflare Edge:** Karena Nightlines berjalan di atas Cloudflare Workers, **Cloudflare Edge secara desain melihat trafik** yang melewati Worker sebagai penyedia infrastruktur.

## Kontrol Operator & Penghapusan Data

- Operator menentukan sendiri apakah fitur opsional seperti Analytics Engine diaktifkan atau tetap nonaktif.
- Penghapusan seluruh data tersimpan dilakukan langsung oleh operator dengan **menghapus namespace Cloudflare KV dan/atau Durable Object (DO)** yang terpasang pada instance Nightlines tersebut.
