# Nightlines v1.0.0 Audit & Verification Report (terhadap NIGHTLINE v2.19.0)

- **Versi:** **`1.0.0`** (rebrand dan restrukturisasi dari basis referensi `nightline-repo` **`v2.19.0`**).
- **Status Audit & Test:** **PASS** (setelah perbaikan 1 bug kritis rebrand CIDR + pembuatan `worker-configuration.d.ts` via `npm run types`); seluruh **17/17 suite `npm run test:all` lulus (105 kelompok, 0 gagal)**, `npm run lint` bersih, `npm run types:check` up to date, dan bundel `worker-single-file.js` berukuran **852.293 B** (`< 1 MiB`).
- **Skill yang dipakai:** `workers-best-practices` (`/home/hatch/.gemini/antigravity-cli/skills/workers-best-practices/SKILL.md` + `references/configuration.md` + `references/runtime-patterns.md`). Catatan: `cloudflare-worker-obfuscate` tidak tersedia pada daftar skill terpasang di lingkungan ini.
- **Catatan Verifikasi Tier 3 (jujur):** Kebijakan meminta verifikasi Tier 3 (`gemini-4-carbon-high` / Gemini 4 Carbon High) untuk audit keamanan/rilis. Di sesi CLI tunggal ini model `gemini-4-carbon-high` **tidak tersedia untuk di-invoke** (subagent hanya menyediakan `inherit`/`flash_lite`/`flash`/`pro` dan tidak ada `/swarm` aktif), sehingga tidak diklaim ada verifikasi Carbon High dan tidak ada substitusi diam-diam; sebagai pengganti, dilakukan *read-only verification pass* menyeluruh atas diff, seluruh `file:line` keamanan, hasil build, dan `receipt.json`.
- **Batasan Kerja:** Pekerjaan dilakukan 100% lokal di `/home/hatch/workspace/nightlines-v1-audit` tanpa `git commit`, `git push`, `wrangler deploy`, maupun perubahan apa pun pada `/home/hatch/workspace/nightline-repo`.

**Ringkasan:** Nightlines v1.0.0 mempertahankan secara utuh seluruh 5 kontrol keamanan inti NIGHTLINE v2.19.0 (XHTTP `packet-up` hardening, pin Ed25519 `DEFAULT_RELEASE_PUBLIC_KEY` fail-closed, enkripsi `cfApi.token` AES-256-GCM at-rest, CSRF/CSP/`SameSite=Strict`, serta Primary Outbound Chain fail-closed SOCKS4/5/HTTPS) dan bebas dari kebocoran kredensial asli pada seluruh tree maupun bundel. Namun audit diff menemukan **1 bug kritis akibat rebrand/penggantian versi massal** (`2.16.0` → `1.0.0` yang mengkorupsi CIDR privat RFC 1918 `172.16.0.0/12` menjadi IP publik `171.0.0.0/12` di 4 titik routing/ekspor + 2 alamat WireGuard test) serta **ketidaksiapan alur checkout bersih** karena `worker-configuration.d.ts` dimasukkan ke `.gitignore` tanpa dijalankan `npm run types` sebelum `test:all`. Bug `171.0.0.0/12` telah diperbaiki secara minimal, `worker-single-file.js` di-build ulang, `npm run types` dijalankan, dan seluruh 17/17 suite `test:all` lulus bersih.

---

## 1. Diff Kode terhadap NIGHTLINE v2.19.0 (`nightline-repo`)

### 1.1. Ringkasan Inventaris & Restrukturisasi Berkas

Total berkas non-`node_modules`/non-`.git`: **174 berkas** (`v2.19.0`) → **112 berkas** (`v1.0.0`) sebelum build/types lokal.

- **Restrukturisasi direktori utama:**
  - `src/*.js` (modul inti) → `src/core/*.js` (18 berkas)
  - `src/installer*` → `src/installer/*` (5 berkas)
  - `build.mjs`, `build-installer.mjs`, `build-lab.mjs` → `scripts/*`
  - `config.json`, `obfuscate-config.json`, `wrangler.central.toml`, `wrangler.installer.toml` → `config/*` (`wrangler.toml` tetap di root)
  - `PRIVACY.md` → `docs/PRIVACY.md`; `FONT_LICENSES.txt` & `THIRD_PARTY_NOTICES.txt` → `docs/legal/*`
  - `fixtures/*` → `tests/fixtures/*`
  - `test*.mjs`, `regression.mjs` → `tests/unit/*` & `tests/e2e/*` (dengan 4 rename berbasis fitur: `test-v215.mjs` → `tests/unit/test-gaming-doh.mjs`, `test-v217.mjs` → `tests/unit/test-xhttp-features.mjs`, `test-v218.mjs` → `tests/unit/test-xhttp-hardening.mjs`, `test-v219.mjs` → `tests/unit/test-release-invariants.mjs`)
  - `tools/verify-nightline.py` → `tools/verify-nightlines.py`
  - `NightLine-Network-Lab.html` → `Nightlines-Network-Lab.html`; `nightline-installer.js` → `nightlines-installer.js`; `assets/nightline-banner.svg` → `assets/nightlines-banner.svg`
- **4 berkas benar-benar baru:**
  - `.editorconfig`
  - `.github/ISSUE_TEMPLATE/bug_report.md`
  - `.github/ISSUE_TEMPLATE/feature_request.md`
  - `.github/PULL_REQUEST_TEMPLATE.md`
- **66 berkas dihapus dari tree:**
  - 17 laporan/rencana historis `NIGHTLINE-v2.*.md`, 2 berkas `docs/superpowers/plans/*`, `receipt.json`, `shot.mjs`
  - 27 tangkapan layar `docs/screenshots/*`
  - 6 salinan font di `assets/fonts/*.woff2` (font sumber di `src/ui/vendor/*.woff2` tetap ada dan di-subset oleh `tools/subset-fonts.py`)
  - 4 dokumen audit/validasi lama (`docs/ASSET_SIZES.json`, `docs/REVISED_DECISIONS_FA.md`, `docs/TESTED_ARTIFACT_SHA256.txt`, `docs/VALIDATION_OUTPUT.txt`)
  - 6 artefak rilis/obfuscated (`worker-single-file.obf.js`, `*.sha256`, `*.sig`)
  - **2 berkas konfigurasi pemindaian rahasia:** `.gitleaks.toml`, `.gitleaksignore`
  - **1 berkas tipe Wrangler:** `worker-configuration.d.ts` (sekarang masuk `.gitignore:14`)

### 1.2. Perbedaan Logika & Konfigurasi yang Material (selain rename/restrukturisasi)

| Lokasi | Perubahan Material vs v2.19.0 | Dampak / Penilaian |
|---|---|---|
| `src/core/sub.js:699`, `src/ui/warp-core.js:19`, `src/ui/warp-extra.js:18,42`, `tests/unit/test-xhttp-features.mjs:633-634` | **[BUG KRITIS — DIPERBAIKI]** Penggantian string versi mengkorupsi CIDR privat `172.16.0.0/12` → `171.0.0.0/12` dan IP tunnel test `172.16.0.{2,3}/32` → `171.0.0.{2,3}/32`. | Mengakibatkan `bypassLAN` membocorkan trafik ke rentang IP publik `171.0.0.0/12` langsung ke internet (`DIRECT`) dan tidak mem-bypass `172.16.0.0/12`. **Sudah diperbaiki kembali ke `172.16.0.0/12`.** |
| `.gitignore:14` & penghapusan `worker-configuration.d.ts` | `worker-configuration.d.ts` dihapus dari repo dan di-gitignore; `tests/unit/test-compat.mjs:128` & `tools/verify-nightlines.py:114` mewajibkan berkas ini ada. | `npm run test:all` gagal di `test:compat` dan `test:python` pada clone baru sebelum `npm run types` dijalankan. CI (`ci.yml:31`) sudah memanggil `npm run types`, tetapi `README.md:74-79` belum mencantumkannya. |
| `.github/workflows/ci.yml:34,45` | `actions/setup-python@v6` diturunkan ke `actions/setup-python@v5`; path obfuscate config disesuaikan ke `config/obfuscate-config.json`. | Tetap kompatibel dengan Python 3.12 dan pipeline CI. |
| `eslint.config.js` | Cakupan lint diperluas dari `['src/**/*.js','*.mjs']` menjadi `['src/**/*.js','scripts/**/*.mjs','tests/**/*.mjs','tools/**/*.mjs']`. | Meningkatkan cakupan lint ke seluruh skrip build, tools, dan test. |
| `src/core/coordinator.js:73,245,276`, `config/wrangler.central.toml:13,17`, `src/core/worker.js:5,2179` | Nama kelas Durable Object berubah `NightLineCoordinator` → `NightlinesCoordinator`; ID DO default `'nightline-state-v1'` → `'nightlines-state-v1'`; prefix rate-limit `'nightline-login:'` → `'nightlines-login:'`; tag migrasi `'nightline-central-v1'` → `'nightlines-central-v1'`. | **Breaking change** bagi migrasi instance `NIGHTLINE` v2.x yang memakai mode central DO (aman untuk rilis baru `Nightlines v1.0.0`, namun perlu dicatat bila ada migrasi). |
| `src/core/protocols.js` & `src/core/worker.js` | Header telemetri `x-nightline-route`, `x-nightline-transport`, `x-nightline-chain-mode`, `x-nightline-doh-cache` → `x-nightlines-*`; field backup `nightlineBackupVersion` → `nightlinesBackupVersion`. | Konsisten untuk branding v1.0.0 (tidak mengubah logika routing/keamanan). |
| `src/core/storage.js:23-26,220,731,931`, `src/core/releases.js:3,17`, `src/core/update-guard.js:45,53,57` | `OFFICIAL_REPO` / `GITHUB_REPO` berubah ke `awaqian/Nightlines`; banner validator berubah ke `^// NIGHTLINES v...` dan `/health\|NIGHTLINES-HEALTH/`; seed fallback `tgProxySecret` `'nightline'` → `'nightlines'`; `PREFERRED_KV_NAMES` `'NIGHTLINE_KV'` → `'NIGHTLINES_KV'`. | Self-updater kini terikat penuh ke repo `awaqian/Nightlines` dan format banner `NIGHTLINES`. |
| `src/core/changes.js:2-21` | Changelog internal panel ditulis ulang dari 6 item `v2.19.0` menjadi 4 item rilis perdana `v1.0.0`. | Sesuai rilis publik v1.0.0. |
| `package.json` | Tambah script `deploy:central`; tambah `repository`/`homepage`/`bugs` (`awaqian/Nightlines`); rename 4 script test (`test:gaming`, `test:xhttp`, `test:xhttp-hardening`, `test:release`); `test:all` tetap **17 suite** (bukan 16). | Struktur script rapi dan selaras dengan direktori `tests/`. |
| `tests/e2e/test.mjs`, `tests/e2e/test-installer.mjs` | Output tangkapan layar E2E dipindahkan dari `docs/screenshots/` ke `.arena/screenshots/`. | Mencegah pencemaran direktori `docs/` saat menjalankan tes lokal. |
| `README.md:92` (nit kecil) | Menulis `obfuscate-config.json` sudah di dalam `config/` (benar secara deskripsi), dan pada baris 75–79 hanya mencantumkan `npm run build` lalu `npm run types:check` + `npm run test:all` tanpa langkah `npm run types`. | Disarankan menambah `npm run types` sebelum `npm run types:check` di `README.md`. |

### 1.3. Catatan Review `workers-best-practices`

- **Positif:** `compatibility_date = "2026-11-26"` mutakhir (`nodejs_compat` aktif default pada runtime tersebut); memakai modul native `node:crypto`, `node:buffer`, `node:zlib`; memakai `timingSafeEqual` dengan hashing fixed-length; `Request.signal` dipropagasikan ke `fetch`; `stream` (`TransformStream`/`pipeTo`) dipakai pada jalur proxy; zero module-level request leakage (XHTTP session map diisolasi dengan IP binding dan batas memori ketat); `upload_source_maps = false` dan `placement.mode = "smart"` aktif.
- **Observasi arsitektur / konfigurasi (informational):**
  1. `[observability] enabled = false` di `wrangler.toml:29-30` & `config/wrangler.central.toml:30-31` disengaja untuk desain *privacy-first stealth* (didokumentasikan di `README.md:66`).
  2. Konfigurasi memakai `wrangler.toml` (skill merekomendasikan `wrangler.jsonc` untuk proyek baru, namun `wrangler.toml` kompatibel penuh dan diverifikasi oleh `tools/verify-nightlines.py`).
  3. Jalur Cloudflare Pages (`env.ASSETS` pada `src/core/worker.js:1613-1616`) menyetel CSP `script-src 'self' 'unsafe-inline' 'unsafe-eval'`, lebih longgar daripada `PANEL_SECURITY_HEADERS` standalone Worker (`src/core/worker.js:1577-1578`) yang ketat memakai `script-src 'self'`.

---

## 2. Verifikasi Keamanan (Perbandingan terhadap Hardening v2.19.0)

| Item Verifikasi | Status | Lokasi Kode (`file:line`) | Bukti & Catatan Teknis |
|---|---|---|---|
| **(a) XHTTP `packet-up` hardening** | **LENGKAP** | `src/core/protocols.js:2425-2515`, `2777-2838`, `3022-3135` | Semua 8 sub-kontrol ada: (1) body cap 2 MiB/paket `XHTTP_MAX_PACKET_BYTES = 2 * 1024 * 1024` (`L2429`, `L3064`, `L3091-3100`); (2) 64 KiB pra-auth `XHTTP_PREAUTH_PACKET_BYTES = 64 * 1024` (`L2430`, `L3091-3100`); (3) `pendingBytes` 4 MiB/sesi (`L2431`) + 32 MiB global (`L2432`, `L2435`, `L2447-2465`, `L3108-3117`); (4) kuota pra-auth global 16 sesi (`L2427`, `L2467-2473`, `L2779-2783`) dengan TTL 10 dtk `XHTTP_PREAUTH_IDLE_TTL_MS = 10_000` (`L2433`, `L2483-2489`); (5) eviksi `lastActivity` hanya untuk sesi pra-auth (`sess.user === null`, `L2438-2445`, `L2490-2494`, `L2779-2783`); (6) IP binding via `cf-connecting-ip` (`L2790`, `L3024-3032` → `404` saat mismatch); (7) ID sesi 16–64 karakter `/^[A-Za-z0-9_-]{16,64}$/` (`L2508`, `L2511`); (8) race fix `410`/`409` pra- dan pasca-`await readXhttpPacketBody` (`L3080-3085`, `L3102-3107`). |
| **(b) Ed25519 `DEFAULT_RELEASE_PUBLIC_KEY` ter-pin** | **LENGKAP** | `src/core/update-guard.js:14`, `28-42`, `73-135`; `src/core/worker.js:2139-2155` | `DEFAULT_RELEASE_PUBLIC_KEY = 'z5ZUCboIVK4xEn0Y07XlIbX1OJ1pMEHwXE5vraZV5EM='` identik byte-per-byte dengan v2.19.0. `resolveReleasePublicKey(env)` mem-fail-closed jika kunci tidak valid dan mengembalikan `{source: 'default', pinned: true}` tanpa env override; `force` tidak dapat mem-bypass tanda tangan pada `/api/update/apply`. |
| **(c) Enkripsi `cfApi.token` AES-256-GCM at-rest** | **LENGKAP** | `src/core/crypto.js:207-277`; `src/core/storage.js:179-193`, `950-955`, `1012-1028`, `1078-1083`; `src/core/state-commit.js` | Prefix `'v1.'`, IV 12 byte deterministik via HMAC-SHA256 (`nl-cfapi-iv-v1:` + token) untuk stabilitas merge kanonis `canon()`, enkripsi `AES-GCM` 256-bit dengan prioritas `NL_CF_API_ENC_KEY` (Base64 32 B) lalu HKDF-SHA256 dari `auth.secret`. Fail-closed saat dekripsi gagal, migrasi otomatis token legacy plaintext, dan preservasi token tak-terbaca saat kunci dicabut sementara. |
| **(d) CSRF / CSP / `SameSite=Strict`** | **LENGKAP** | `src/core/worker.js:226`, `445-448`, `682`, `1493`, `1576-1582`, `1602`, `1613-1619` | Validasi `Origin !== url.origin` + `Sec-Fetch-Site !== 'same-origin'` → HTTP `403`; cookie sesi & logout memakai `HttpOnly; SameSite=Strict` (+ `; Secure` pada HTTPS); `PANEL_SECURITY_HEADERS` menyetel CSP ketat `default-src 'self'; script-src 'self'; ... frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`. *(Catatan: jalur Pages `env.ASSETS` di `L1615` menambahkan `'unsafe-inline' 'unsafe-eval'` pada `script-src`, identik dengan v2.19.0).* |
| **(e) Primary Chain fail-closed (SOCKS4/5/HTTPS saja)** | **LENGKAP** | `src/core/chain.js:12-13`, `28-55`, `71-85`, `630-731`; `src/core/protocols.js:267-271`, `993-1010`, `1598-1599`, `2646-2647` | `ALLOWED_CHAIN_PROTOCOLS` membatasi ketat ke `socks4`, `socks4a`, `socks5`, `socks5h`, `socks`, `https` (HTTP biasa, VLESS/VMess/Trojan/SS/WG/Reality/Hy2 ditolak). `normalizeChainMode` selalu `'primary'`, `buildOutboundRoutePlan` menjadikan chain satu-satunya rute tanpa fallback `direct`/`proxyip`/`nat64`, dan gagal tertutup pada jalur WS maupun XHTTP. *(Pembaruan: bug `171.0.0.0/12` di `sub.js`/`warp-*.js` berada pada aturan bypass LAN ekspor klien, bukan Primary Chain Worker, dan telah diperbaiki).* |

---

## 3. Pemindaian Rahasia & UUID

Pemindaian dilakukan terhadap **seluruh tree** (termasuk `docs/`, `.github/`, `tests/fixtures/`, `tools/`, `src/`, `scripts/`, `config/`, serta bundel `worker-single-file.js`, `nightlines-installer.js`, dan `Nightlines-Network-Lab.html`).

- **Hasil Pemindaian Rahasia / Kredensial:** **0 rahasia asli ditemukan.**
  - Tidak ada private key PEM (`-----BEGIN ... PRIVATE KEY-----`), AWS key (`AKIA...`), Slack token, Telegram Bot token, JWT, maupun API token Cloudflare/GitHub asli.
  - `TEST-ONLY-keys.json` sudah tidak ada di working tree dan diblokir oleh `.gitignore:18-19`.
  - Satu string pola `ghp_012345678901234567890123456789012345` di `tests/e2e/test-installer.mjs:48` adalah token uji negatif (*mock invalid token*) dan string seperti `cf_valid_test_token_1234567890` / `AdminPassword24!` adalah data uji sintetik di `tests/` atau preview UI (`src/ui/app.js:1041-1083`).
- **Daftar Lengkap UUID yang Ditemukan:**
  - `11111111-1111-4111-8111-111111111111` (17 kemunculan di `src/ui/app.js:1303` dan `tests/`): **Diizinkan** (UUID dummy standar).
  - `c48619fe-8f02-49e0-b9e9-edf763e17e21` (`src/core/vmess.js:13`): **Konstanta protokol resmi VMess AEAD KDF (`VMESS_MAGIC`)**, wajib ada secara spesifikasi V2Ray/Xray, bukan kredensial/UUID pengguna.
  - `00000000-0000-0000-0000-000000000000` (`src/core/sub.js:513,526,527,1262`, `tools/verify-nightlines.py:165`) & `00000000-0000-4000-8000-000000000000` (`src/ui/index.html:529`): Nil/placeholder UUID untuk notice info/input placeholder.
  - UUID dummy repetitif di file test: `22222222-2222-4222-8222-222222222222` (`tests/unit/test-hardening.mjs:26`, `tests/unit/test-xhttp-features.mjs:49`), `33333333-3333-4333-8333-333333333333` (`tests/unit/test-hardening.mjs:27`), `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa` (`tests/e2e/regression.mjs:94`), `11111111-2222-4333-8444-555555555555` (`tests/unit/test-vmess.mjs:26`).
  - **Temuan Kepatuhan UUID (warisan v2.19.0 — 3 UUID non-`11111111-...` yang tampak acak):**
    1. `9d4c1f2e-77b3-4a51-9c2e-1f0b6d3a8e44` — `src/ui/app.js:1041` (data demo interaktif `u_demo1`, masuk ke `worker-single-file.js` dalam bentuk terkompresi UI gzip)
    2. `3b8a91c0-51f4-4d88-87a1-6c2d9e0f1122` — `src/ui/app.js:1048` (data demo interaktif `u_demo2`, masuk ke `worker-single-file.js` dalam bentuk terkompresi UI gzip)
    3. `b9ac52fc-ec0f-4f3b-9ee6-c967ed402153` — `tests/e2e/regression.mjs:20`, `tests/unit/test-vmess.mjs:25`, `tools/verify-nightlines.py:213` (UUID uji tetap)
    - Meski ketiga UUID ini adalah data demo/uji warisan dari `nightline-repo` v2.19.0 dan bukan kredensial aktif, jika kebijakan rilis mensyaratkan **hanya** `11111111-1111-4111-8111-111111111111` yang boleh muncul, ketiganya sebaiknya dinormalisasi ke `11111111-1111-4111-8111-111111111111` (lihat §6).

---

## 4. Ukuran Bundle & Integritas Build (`v1.0.0`)

Hasil pasca-perbaikan `172.16.0.0/12` dan `npm run build`:

| Artefak | Ukuran | Sisa dari 1 MiB (1.048.576 B) | `node --check` | SHA-256 |
|---|---:|---:|---|---|
| `worker-single-file.js` | **852.293 B** (832,3 KiB) | **196.283 B** | **PASS** | `57ea318f565502c0901f7904c2e2d7d5e932efb0769c0d813562d82ba456c967` |
| `nightlines-installer.js` | **110.469 B** (107,9 KiB) | — | **PASS** | `3a1962a75261919e89817489d7f9b5e315d1e6584dabcae20a1376eb99ebae5c` |
| `Nightlines-Network-Lab.html` | **54.445 B** | — | — | `4d7cb31a8e8360c73a2578a4ee8ff7285ff91f164f2da30d12028a123310c225` |
| `worker-configuration.d.ts` | **652.880 B** | — | `types:check` **PASS** | *(dihasilkan `npm run types`, gitignored)* |
| Signature audit (`scripts/build.mjs`) | **0 / 52** pola terlarang | — | **PASS** | Banner baris-1: `// NIGHTLINES v1.0.0 — Cloudflare Workers Standalone Edition` |

---

## 5. Hasil Test & Verifikasi

- **Lingkungan verifikasi:** Node.js **`v24.22.1`**, Wrangler **`4.169.1`**, Python **`3.12.3`**, fontTools **`4.46.0`**.
- **Perintah build/lint/types:**
  - `npm ci`: **PASS** (`added 186 packages in 9s`).
  - `npm run lint` (`eslint .`): **PASS** (0 error, 0 warning).
  - `npm run types && npm run types:check`: **PASS** (`Types at worker-configuration.d.ts are up to date`). *(Prasyarat wajib pada clone bersih sebelum `npm run test:all` karena `worker-configuration.d.ts` berada di `.gitignore`.)*
  - `npm run build`: **PASS** (`worker-single-file.js` 852.293 B `< 1 MiB`, 0/52 signature terlarang).
  - `npm audit --audit-level=high`: **TIDAK DAPAT DIJALANKAN DI SANDBOX** (`403 Forbidden - POST https://registry.npmjs.org/-/npm/v1/security/audits/quick - policy_denied`).
- **Catatan jumlah suite:** Prompt menyebut "16 suite", namun `package.json` `test:all` pada Nightlines v1.0.0 (sama seperti v2.19.0) berisi **17 suite**. Seluruh **17/17 suite PASS (total 105 kelompok, 0 gagal)**:

| # | Perintah Suite | Kelompok Lulus | Gagal | Hasil |
|---:|---|---:|---:|---|
| 1 | `npm run test:storage` | 5 | 0 | **PASS** |
| 2 | `npm run test:network` | 1 | 0 | **PASS** |
| 3 | `npm run test:releases` | 4 | 0 | **PASS** |
| 4 | `npm run test:regression` | 7 | 0 | **PASS** |
| 5 | `npm run test:pages` | 2 | 0 | **PASS** |
| 6 | `npm run test:smoke` | 1 | 0 | **PASS** |
| 7 | `npm run test:vmess` | 7 | 0 | **PASS** |
| 8 | `npm run test:chain` | 7 | 0 | **PASS** |
| 9 | `npm run test:fallback` | 11 | 0 | **PASS** |
| 10 | `npm run test:compat` | 6 | 0 | **PASS** |
| 11 | `npm run test:hardening` | 4 | 0 | **PASS** |
| 12 | `npm run test:primary-chain` | 5 | 0 | **PASS** |
| 13 | `npm run test:gaming` | 7 | 0 | **PASS** |
| 14 | `npm run test:xhttp` | 8 | 0 | **PASS** |
| 15 | `npm run test:xhttp-hardening` | 21 *(16 kelompok + 5 `node:test`)* | 0 | **PASS** |
| 16 | `npm run test:release` | 5 | 0 | **PASS** |
| 17 | `npm run test:python` | 4 | 0 | **PASS** |
| | **Total** | **105** | **0** | **PASS (17/17)** |

---

## 6. Perbaikan yang Dilakukan & Tindak Lanjut Eksplisit

### Perbaikan Minimal pada Sesi Audit Ini
1. Mengembalikan CIDR RFC 1918 `171.0.0.0/12` → `172.16.0.0/12` pada:
   - `src/core/sub.js:699`
   - `src/ui/warp-core.js:19`
   - `src/ui/warp-extra.js:18` dan `src/ui/warp-extra.js:42`
2. Mengembalikan alamat WireGuard uji `171.0.0.2/32`, `171.0.0.3/32` → `172.16.0.2/32`, `172.16.0.3/32` pada `tests/unit/test-xhttp-features.mjs:633-634`.
3. Menjalankan `npm run build` agar `src/generated/*`, `worker-single-file.js`, `nightlines-installer.js`, dan `Nightlines-Network-Lab.html` memuat perbaikan tersebut.

### Rekomendasi Tindak Lanjut
1. **Tambahkan `npm run types` di `README.md` (atau sebelum `test:compat`/`test:python`):** `README.md:74-79` saat ini menulis `npm run build` lalu `npm run types:check` dan `npm run test:all` tanpa `npm run types`, sehingga pengguna baru di clone bersih akan gagal di `test:compat` dan `test:python`.
2. **Normalisasi 3 UUID demo/uji warisan v2.19.0 (§3):** Ganti `9d4c1f2e-77b3-4a51-9c2e-1f0b6d3a8e44` (`src/ui/app.js:1041`), `3b8a91c0-51f4-4d88-87a1-6c2d9e0f1122` (`src/ui/app.js:1048`), dan `b9ac52fc-ec0f-4f3b-9ee6-c967ed402153` (`tests/e2e/regression.mjs:20`, `tests/unit/test-vmess.mjs:25`, `tools/verify-nightlines.py:213`) ke `11111111-1111-4111-8111-111111111111` (atau `22222222-...`) bila ingin mematuhi aturan ketat "hanya UUID dummy `11111111-...`".
3. **Pertimbangkan memulihkan `.gitleaks.toml` / `.gitleaksignore`:** Kedua berkas konfigurasi pemindai rahasia yang ada di `v2.19.0` hilang di `v1.0.0`.
4. **Jalankan verifikasi Tier 3 (`gemini-4-carbon-high`) & CI GitHub Actions (`npm audit` + obfuscate build) di lingkungan penuh:** Karena sandbox memblokir `npm audit` (`403`) dan model Carbon High tidak tersedia pada sesi ini.
5. **Tinjau CSP jalur Pages `env.ASSETS` (`src/core/worker.js:1615`):** Evaluasi apakah `'unsafe-inline' 'unsafe-eval'` pada `script-src` Pages masih diperlukan atau dapat disamakan dengan CSP ketat standalone Worker (`script-src 'self'`).
