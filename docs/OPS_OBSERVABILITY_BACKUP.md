# Nightlines 1.3.0 — Observabilitas, OCI Monitoring/Telegram, Watchdog & Backup 3-2-1

> **Aturan Keamanan:** Dokumen ini tidak menyimpan token, kata sandi, tautan proxy, OCID, fingerprint, UUID tunnel, atau IP VPS live. Semua kredensial dibaca saat runtime melalui environment variable atau berkas berizin `0600`.

---

## 1. Workers Analytics Engine (`NL_ANALYTICS`)

`wrangler.toml` dan `config/wrangler.central.toml` mengaktifkan binding opsional:

```toml
[[analytics_engine_datasets]]
binding = "NL_ANALYTICS"
dataset = "nightlines_metrics"
```

- **Aktivasi:** Binding `NL_ANALYTICS` baru aktif pada Worker setelah deploy berikutnya menggunakan konfigurasi ini (gratis hingga 100.000 data point/hari di Cloudflare Free Plan). Saat tidak terikat (mis. deploy via Dashboard tanpa binding), `emitRouteAnalytics()` melakukan no-op nol biaya tanpa menulis ke KV.
- **Skema Data Point (`src/core/protocols.js` & `src/core/worker.js`):**
  - `indexes[0]`: `route` (`direct`, `chain`, `proxyip`, `nat64`, `none`, `ratelimit`)
  - `blobs`: `[route, mode, transport, status ('ok'|'fail'), target, error]`
  - `doubles`: `[rttMs, okFlag (1|0), attempts, upBytes, downBytes]`
- **Ringkasan Panel Admin (`src/ui/index.html` & `src/ui/app.js`):**
  - Kartu **Observability & Usage Summary** menampilkan status `NL_ANALYTICS`, `RATE_LIMITER`, `DoH Cache` (`hits / misses`), jumlah pelanggan aktif/koneksi/byte, serta ringkasan hitungan rute per isolate yang diambil dari `GET /api/bootstrap` dan `GET /api/routes`.

### Contoh Query SQL Analytics Engine (Cloudflare Dashboard / GraphQL)

```sql
SELECT
  blob1 AS route,
  blob2 AS mode,
  blob3 AS transport,
  blob4 AS status,
  COUNT() AS events,
  AVG(double1) AS avg_rtt_ms
FROM nightlines_metrics
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
GROUP BY route, mode, transport, status
ORDER BY events DESC
```

---

## 2. OCI Monitoring & Notifications ke Telegram

Gunakan [`tools/ops/oci-monitoring-telegram.py`](../tools/ops/oci-monitoring-telegram.py). Skrip ini tidak menyimpan secret dan membaca seluruh konfigurasi dari environment variable atau berkas `--env-file` (`chmod 600`):

- `OCI_CONFIG_FILE` (default `~/.oci/config`)
- `OCI_COMPARTMENT_ID` (opsional; fallback ke `tenancy` pada `~/.oci/config`)
- `OCI_ALERT_WEBHOOK_URL` (endpoint HTTPS untuk ONS Subscription, misalnya relay Worker kecil yang meneruskan payload ONS ke Telegram Bot API)
- `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID` (hanya untuk notifikasi langsung / pesan uji runtime)

### Alarm yang Didefinisikan

| Alarm | Namespace | Query MQL | Severity | Tujuan |
|---|---|---|---|---|
| `nightlines-worker-health-down` | `nightlines_ops` | `WorkerHealthOk[1m].min() < 1` (`PT2M`) | CRITICAL | Mendeteksi `/health` Worker gagal / timeout |
| `nightlines-tunnel-down` | `nightlines_ops` | `TunnelReadyConnections[1m].min() < 1` (`PT2M`) | CRITICAL | Mendeteksi koneksi `cloudflared` turun ke 0 |
| `nightlines-vps-resource-quota` | `oci_computeagent` | `CpuUtilization[5m].mean() > 85 \|\| MemoryUtilization[5m].mean() > 88` (`PT10M`) | WARNING | Beban CPU/RAM VPS Oracle |
| `nightlines-vps-disk-high` | `nightlines_ops` | `DiskUsedPct[5m].max() > 85` (`PT5M`) | WARNING | Kapasitas disk root `/` mendekati penuh |
| `nightlines-oci-idle-reclaim-guard` | `oci_computeagent` | `CpuUtilization[1h].percentile(.95) < 20` (`PT12H`) | INFO | Pemantau ambang reklamasi idle Always Free OCI |

### Perintah Setup

```bash
# 1. Tampilkan rencana topic + alarm (read-only)
python3 tools/ops/oci-monitoring-telegram.py setup-plan

# 2. Pratinjau tanpa eksekusi (dry-run)
python3 tools/ops/oci-monitoring-telegram.py apply

# 3. Eksekusi pembuatan topic/subscription/alarm OCI (membutuhkan env runtime)
OCI_ALERT_WEBHOOK_URL="https://<your-webhook-relay>" \
  python3 tools/ops/oci-monitoring-telegram.py apply --confirm

# 4. Uji notifikasi Telegram (hanya kirim jika env var tersedia)
TELEGRAM_BOT_TOKEN="<runtime-env>" TELEGRAM_CHAT_ID="<runtime-env>" \
  python3 tools/ops/oci-monitoring-telegram.py notify-telegram --severity INFO --title "Nightlines Test" --message "P2 webhook check"
```

---

## 3. Watchdog Ringan di Oracle AMD (`fr1`)

Berkas templat:
- [`tools/ops/nightlines-watchdog.sh`](../tools/ops/nightlines-watchdog.sh)
- [`tools/ops/nightlines-watchdog.service`](../tools/ops/nightlines-watchdog.service)

Prosedur pemasangan:
1. Salin `nightlines-watchdog.sh` ke `/opt/nightlines-watchdog/watchdog.sh` (`chmod 0755`).
2. Buat `/opt/nightlines-watchdog/watchdog.env` (`chmod 0600`) berisi `WORKER_HEALTH_URL=https://<worker-test>.workers.dev/health`, `CLOUDFLARED_METRICS_PORTS="20241 20242"`, `CHECK_INTERVAL_SEC=60`, `LOG_FILE=/var/log/nightlines-watchdog/watchdog.log`, `REDACT_URL=1` (dan opsional `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`).
3. Uji sekali jalan dengan `--once` (pastikan `/var/log/nightlines-watchdog` dimiliki `ubuntu:ubuntu` mode `0750` — unit systemd juga mengonfigurasi `LogsDirectory=nightlines-watchdog`), pasang unit systemd `Restart=always` (`MemoryMax=48M`, `CPUQuota=10%`), dan pasang logrotate.
4. Watchdog **hanya memantau dan mencatat JSONL**; tidak pernah me-restart atau mengganggu `AdGuardHome`, `gost`, `Sub2API`, `sing-box`, maupun `oci-claimer.service`.

---

## 4. Backup 3-2-1 Terenkripsi Tanpa Kartu

Gunakan [`tools/ops/nightlines-backup-321.py`](../tools/ops/nightlines-backup-321.py):

- **Enkripsi:** AES-256-GCM (`PBKDF2-HMAC-SHA256`, 310.000 iterasi, magic `NLBK1`) sebelum berkas keluar dari mesin. Arsip tar plaintext hanya berada di direktori temp `0700` dan langsung dihapus di blok `finally`.
- **3 Salinan / 2 Media / 1 Off-site:**
  1. **Salinan 1 (Lokal Oracle AMD):** `/var/backups/nightlines/*.tar.gz.enc` + `.sha256` (`chmod 0600`).
  2. **Salinan 2 (OCI Object Storage Always Free):** Bucket privat `nightlines-backup` (`NoPublicAccess`, tanpa kartu tambahan di luar kuota Always Free 20 GiB).
  3. **Salinan 3 (Off-site Hub Debian):** `/var/backups/nightlines-offsite/*.tar.gz.enc` + `.sha256` (`chmod 0600`).
- **Uji Restore Aman (ke direktori sementara `0700`, tidak menimpa konfigurasi live):**

```bash
sudo python3 /opt/nightlines-backup/nightlines-backup-321.py restore \
  --oci-config /home/ubuntu/.oci/config \
  --passphrase-file /etc/nightlines-backup/passphrase.key \
  --bucket nightlines-backup \
  --from-oci oracle-amd/<archive-name>.tar.gz.enc \
  --dest /tmp/nl-restore-verify
```
