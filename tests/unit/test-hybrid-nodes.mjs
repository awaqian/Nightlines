import assert from 'node:assert/strict';
import {
  MAX_EXTERNAL_VPS_NODES,
  parseExternalVpsNodes,
  parseExternalVpsUri,
} from '../../src/core/hybrid-nodes.js';
import { parseChainProxy } from '../../src/core/chain.js';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../../src/core/storage.js';
import { buildClashYaml, buildSingboxConfig, buildUriLines } from '../../src/core/sub.js';

const REALITY_URI =
  'vless://11111111-2222-4333-8444-555555555555@vps-sg.example.com:443?security=reality&pbk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg&sni=www.microsoft.com&sid=a1b2&fp=chrome&flow=xtls-rprx-vision#Oracle-SG-REALITY';
const HY2_URI =
  'hysteria2://super-secret-hy2@vps-sg.example.com:8443?sni=vps-sg.example.com&upmbps=40&downmbps=180#Oracle-SG-HY2';
const ANYTLS_URI =
  'anytls://anytls-pass@vps-jp.example.com:443?sni=vps-jp.example.com&fp=firefox#JP-AnyTLS';
const SHADOWTLS_URI =
  'ss://MjAyMi1ibGFrZTMtYWVzLTEyOC1nY206c3MtcGFzcw==@vps-hk.example.com:443?plugin=shadow-tls%3Bversion%3D3%3Bhost%3Dwww.microsoft.com%3Bpassword%3Dstls-pass#HK-ShadowTLS';

const SAMPLE_USER = {
  id: 'u-hybrid-1',
  name: 'HybridTester',
  uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  password: 'trojan-password-test',
  subToken: 'tok_hybrid_123456789012345678901234',
  enabled: true,
  usedBytes: 0,
  limitBytes: 0,
  effectiveExpiresAt: 0,
  remainingDays: 0,
  startOnFirstUse: false,
  expiryDays: 0,
  status: 'active',
};

// 1. Parse all 4 supported Hybrid VPS protocols
const parsed = parseExternalVpsNodes([REALITY_URI, HY2_URI, ANYTLS_URI, SHADOWTLS_URI]);
assert.equal(parsed.errors.length, 0, `Expected 0 errors, got: ${parsed.errors.join('; ')}`);
assert.equal(parsed.nodes.length, 4);
assert.equal(parsed.nodes[0].kind, 'vless-reality');
assert.equal(parsed.nodes[0].plane, 'tcp');
assert.equal(parsed.nodes[1].kind, 'hysteria2');
assert.equal(parsed.nodes[1].plane, 'udp');
assert.equal(parsed.nodes[2].kind, 'anytls');
assert.equal(parsed.nodes[2].plane, 'tcp');
assert.equal(parsed.nodes[3].kind, 'shadowtls-v3');
assert.equal(parsed.nodes[3].plane, 'tcp');
console.log('PASS [1/6] Parses VLESS+REALITY, Hysteria2, AnyTLS, and ShadowTLS V3 cleanly.');

// 2. Reject invalid schemes, missing required params, localhost, and CRLF injection
assert.equal(parseExternalVpsUri('socks5://user:pass@proxy.example.com:1080').ok, false);
assert.equal(parseExternalVpsUri('vless://11111111-2222-4333-8444-555555555555@vps.example.com:443?security=tls').ok, false);
assert.equal(parseExternalVpsUri('hysteria2://@vps.example.com:443').ok, false);
assert.equal(parseExternalVpsUri('hysteria2://pass@127.0.0.1:443').ok, false);
assert.equal(parseExternalVpsUri(`${HY2_URI}\r\nX-Injected: true`).ok, false);
assert.equal(parseExternalVpsUri('ss://MjAyMi1ibGFrZTMtYWVzLTEyOC1nY206c3MtcGFzcw==@vps.example.com:443').ok, false);
console.log('PASS [2/6] Rejects disallowed schemes, missing REALITY/ShadowTLS params, localhost, and CRLF.');

// 3. ChainProxy strict boundary remains completely intact
assert.throws(() => parseChainProxy(REALITY_URI), /tidak didukung|hanya/i);
assert.throws(() => parseChainProxy(HY2_URI), /tidak didukung|hanya/i);
assert.throws(() => parseChainProxy(ANYTLS_URI), /tidak didukung|hanya/i);
console.log('PASS [3/6] Worker chainProxy still strictly rejects VLESS/Hysteria2/AnyTLS.');

// 4. Storage sanitization preserves valid URIs and caps at MAX_EXTERNAL_VPS_NODES
const sanitized = sanitizeSettings({
  externalVpsNodes: [REALITY_URI, HY2_URI, 'invalid://ignored'],
  gamingPreset: true,
}, DEFAULT_SETTINGS);
assert.deepEqual(sanitized.externalVpsNodes, [REALITY_URI, HY2_URI]);
assert.equal(MAX_EXTERNAL_VPS_NODES, 20);
console.log('PASS [4/6] sanitizeSettings persists validated externalVpsNodes cleanly.');

// 5. Clash/Mihomo YAML merges external nodes + Auto-TCP/Auto-UDP dual-route groups + preserves MLBB bypass
const clashYaml = buildClashYaml(
  SAMPLE_USER,
  { ...sanitized, externalVpsNodes: [REALITY_URI, HY2_URI, ANYTLS_URI, SHADOWTLS_URI] },
  'panel.example.com'
);
assert(clashYaml.includes('name: "Oracle-SG-REALITY"'), 'Clash YAML missing REALITY node');
assert(clashYaml.includes('flow: "xtls-rprx-vision"'), 'Clash YAML missing REALITY flow');
assert(clashYaml.includes('type: hysteria2'), 'Clash YAML missing Hysteria2 node');
assert(clashYaml.includes('type: anytls'), 'Clash YAML missing AnyTLS node');
assert(clashYaml.includes('plugin: shadow-tls'), 'Clash YAML missing ShadowTLS V3 node');
assert(clashYaml.includes('name: "Auto-TCP"'), 'Clash YAML missing Auto-TCP group');
assert(clashYaml.includes('name: "Auto-UDP"'), 'Clash YAML missing Auto-UDP group');
assert(clashYaml.includes('mobilelegends.com,DIRECT'), 'Clash YAML must preserve MLBB direct bypass');
console.log('PASS [5/6] Clash/Mihomo YAML merges Hybrid VPS nodes with Auto-TCP/Auto-UDP & MLBB bypass.');

// 6. Sing-box JSON & URI list merge all external nodes (including ShadowTLS V3 detour pair)
const sb = buildSingboxConfig(
  SAMPLE_USER,
  { ...sanitized, externalVpsNodes: [REALITY_URI, HY2_URI, ANYTLS_URI, SHADOWTLS_URI] },
  'panel.example.com'
);
const outMap = new Map(sb.outbounds.map((o) => [o.tag, o]));
assert(outMap.has('Auto-TCP'), 'Sing-box missing Auto-TCP urltest group');
assert(outMap.has('Auto-UDP'), 'Sing-box missing Auto-UDP urltest group');
assert.equal(outMap.get('Oracle-SG-REALITY')?.tls?.reality?.enabled, true);
assert.equal(outMap.get('Oracle-SG-HY2')?.type, 'hysteria2');
assert.equal(outMap.get('JP-AnyTLS')?.type, 'anytls');
assert.equal(outMap.get('HK-ShadowTLS')?.type, 'shadowsocks');
assert.equal(outMap.get('HK-ShadowTLS')?.detour, 'HK-ShadowTLS-stls');
assert.equal(outMap.get('HK-ShadowTLS-stls')?.type, 'shadowtls');
const uriLines = buildUriLines(SAMPLE_USER, sanitized, 'panel.example.com');
assert(uriLines.includes(REALITY_URI), 'URI list missing REALITY node');
assert(uriLines.includes(HY2_URI), 'URI list missing Hysteria2 node');
console.log('PASS [6/6] Sing-box JSON (with ShadowTLS V3 detour + Auto-TCP/UDP) & URI list verified.');
console.log('ALL 6/6 HYBRID VPS DUAL-ROUTE TESTS PASSED!');
