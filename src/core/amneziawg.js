/**
 * AmneziaWG Profile Generator (Cloudflare WARP-Safe vs. Self-Hosted AmneziaWG 3.1 VPS).
 *
 * Protocol invariants:
 *   - Cloudflare WARP servers reject modified WireGuard headers: mode `warp` strictly locks
 *     S1=S2=S3=S4=0 and H1=1, H2=2, H3=3, H4=4, applying only junk packets (Jc/Jmin/Jmax) and CPS hex (I1).
 *   - Self-hosted AmneziaWG 3.1 KVM VPS (`vps-awg31`) uses CSPRNG non-standard S1-S4 and H1-H4 headers.
 *   - Private keys are never required by the server; blank input emits a safe client-side placeholder.
 */

const WARP_DEFAULT_PUBKEY = 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=';
const WARP_DEFAULT_ENDPOINT = '162.159.192.1:2408';

function randomInt(min, max) {
  const span = max - min + 1;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return min + (buf[0] % span);
}

function randomHexBytes(byteCount) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateUniqueHeaders() {
  const used = new Set();
  const out = [];
  while (out.length < 4) {
    // Keep strictly above standard WireGuard message types (1..4) and within signed 32-bit range
    const candidate = randomInt(100_000, 2_147_483_000);
    if (!used.has(candidate)) {
      used.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

function sanitizeLineValue(raw, fallback, maxLen = 128) {
  const clean = String(raw || '').replace(/[\r\n\0]/g, '').trim().slice(0, maxLen);
  return clean || fallback;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/**
 * Generates an AmneziaWG `.conf` profile and structured metadata.
 */
export function generateAmneziaWgProfile(options = {}) {
  const mode = options.mode === 'vps-awg31' ? 'vps-awg31' : 'warp';
  const gamingMlbb = options.gamingMlbb === true;

  const privateKey = sanitizeLineValue(options.privateKey, 'YOUR_CLIENT_PRIVATE_KEY', 64);
  const publicKey = sanitizeLineValue(
    options.peerPublicKey,
    mode === 'warp' ? WARP_DEFAULT_PUBKEY : 'YOUR_VPS_AWG31_PUBLIC_KEY',
    64
  );
  const endpoint = sanitizeLineValue(
    options.endpoint,
    mode === 'warp' ? WARP_DEFAULT_ENDPOINT : 'vps.example.com:51820',
    128
  );

  const addressV4 = sanitizeLineValue(options.addressV4, '172.16.0.2/32', 48);
  const addressV6 = sanitizeLineValue(options.addressV6, '', 64);
  const addressLine = gamingMlbb || !addressV6 ? addressV4 : `${addressV4}, ${addressV6}`;

  const dns = gamingMlbb
    ? '1.1.1.1, 8.8.8.8'
    : sanitizeLineValue(options.dns, '1.1.1.1, 1.0.0.1', 96);
  const mtu = gamingMlbb ? 1280 : clampInt(options.mtu, 1200, 1420, 1280);
  const keepalive = gamingMlbb ? 15 : clampInt(options.keepalive, 0, 120, 20);
  const allowedIps = gamingMlbb ? '0.0.0.0/0' : sanitizeLineValue(options.allowedIps, '0.0.0.0/0, ::/0', 128);

  const jc = clampInt(options.jc, 1, 12, mode === 'warp' ? 4 : 5);
  const jmin = clampInt(options.jmin, 8, 512, 40);
  const jmax = Math.max(jmin + 10, clampInt(options.jmax, 16, 1024, 70));

  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let h1 = 1;
  let h2 = 2;
  let h3 = 3;
  let h4 = 4;

  if (mode === 'vps-awg31') {
    s1 = clampInt(options.s1, 15, 150, randomInt(24, 96));
    s2 = clampInt(options.s2, 15, 150, randomInt(24, 96));
    if (s1 + 56 === s2) s2 += 12; // Avoid WireGuard handshake size collision
    s3 = clampInt(options.s3, 8, 64, randomInt(16, 48));
    s4 = clampInt(options.s4, 8, 64, randomInt(16, 48));
    const [rh1, rh2, rh3, rh4] = generateUniqueHeaders();
    h1 = clampInt(options.h1, 5, 2_147_483_647, rh1);
    h2 = clampInt(options.h2, 5, 2_147_483_647, rh2);
    h3 = clampInt(options.h3, 5, 2_147_483_647, rh3);
    h4 = clampInt(options.h4, 5, 2_147_483_647, rh4);
  }

  // Pre-handshake CPS hex mimicry packet (safe for both WARP and self-hosted AWG 3.1)
  const cpsHex = sanitizeLineValue(options.i1, `<b 0x${randomHexBytes(16)}>`, 256);

  const lines = [
    `# Nightlines AmneziaWG Profile (${mode === 'warp' ? 'Cloudflare WARP-Safe' : 'Self-Hosted AmneziaWG 3.1 VPS'}${gamingMlbb ? ' · MLBB Gaming' : ''})`,
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${addressLine}`,
    `DNS = ${dns}`,
    `MTU = ${mtu}`,
    `Jc = ${jc}`,
    `Jmin = ${jmin}`,
    `Jmax = ${jmax}`,
    `S1 = ${s1}`,
    `S2 = ${s2}`,
    `S3 = ${s3}`,
    `S4 = ${s4}`,
    `H1 = ${h1}`,
    `H2 = ${h2}`,
    `H3 = ${h3}`,
    `H4 = ${h4}`,
    `I1 = ${cpsHex}`,
    '',
    '[Peer]',
    `PublicKey = ${publicKey}`,
    `AllowedIPs = ${allowedIps}`,
    `Endpoint = ${endpoint}`,
    ...(keepalive > 0 ? [`PersistentKeepalive = ${keepalive}`] : []),
    '',
  ];

  return {
    ok: true,
    mode,
    gamingMlbb,
    warpSafeHeaders: mode === 'warp',
    filename: `nightlines-${mode}${gamingMlbb ? '-mlbb' : ''}.conf`,
    params: { mtu, keepalive, jc, jmin, jmax, s1, s2, s3, s4, h1, h2, h3, h4, i1: cpsHex },
    config: lines.join('\n'),
  };
}
