#!/usr/bin/env node
/**
 * NIGHTLINES v1.3.0 — Total-AST Polymorphic + Gzip-XOR Stealth Build Pipeline
 *
 * Combines & upgrades the proven Cloudflare Worker stealth architectures from production panels:
 *   1. Subsets JetBrains Mono & Vazirmatn (Regular + Bold) via single-process cached Python (`tools/subset-fonts.py`).
 *   2. Packs inline UI, public immutable assets, and Network Lab via gzip level-9 + CSPRNG 16-byte XOR
 *      single-pass binary placeholders (no double-base64 inflation, keeps bundle cleanly < 1 MiB).
 *   3. Targets Cloudflare Workers 2026-11-26 native Node.js APIs (`node:crypto`, `node:buffer`, `node:zlib`)
 *      as clean external ESM imports (zero polyfill bloat).
 *   4. Total-AST Babel pass (`@babel/parser` + `@babel/traverse` + `@babel/generator`):
 *        - Redirects Worker/Web/Stream/Crypto globals (`WebSocketPair`, `DecompressionStream`,
 *          `ReadableStream`, `WritableStream`, `Headers`, `Request`, `Response`, `URL`, `crypto`,
 *          `fetch`, etc.) through `globalThis[dec(idx)]`.
 *        - Encodes 100% of StringLiterals, TemplateLiterals, RegExpLiterals, ObjectProperties,
 *          ObjectMethods, MemberExpressions, and OptionalMemberExpressions into a CSPRNG-shuffled
 *          per-entry XOR+Base64 table with index-keyed phase `(j + i) & 15` and O(1) V8 SMI array cache.
 *   5. Mangles all identifiers via `esbuild` (zero `_0x` / `func_dec` / `eval` / `new Function` signatures)
 *      and wraps array lines <= 104 chars so Quick Edit / mobile paste never truncates.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import babelGeneratorModule from '@babel/generator';
import * as babelParser from '@babel/parser';
import babelTraverseModule from '@babel/traverse';
import * as t from '@babel/types';
import * as esbuild from 'esbuild';

const babelTraverse = babelTraverseModule.default || babelTraverseModule;
const babelGenerate = babelGeneratorModule.default || babelGeneratorModule;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (...p) => path.join(root, ...p);
const read = (p) => fs.readFileSync(p, 'utf8');
const config = JSON.parse(read(P('config/config.json')));
const pkg = JSON.parse(read(P('package.json')));
const VERSION = pkg.version || '1.0.0';

const {INSTALLED_CHANGES}=await import('../src/core/changes.js');
if(INSTALLED_CHANGES.version!==VERSION||!INSTALLED_CHANGES.items?.length)throw Error('Add the installed release notes for '+VERSION+' to src/core/changes.js before publishing.');

const BUILD_PAGES = process.argv.includes('--pages');
fs.mkdirSync(P('.arena/fonts'), { recursive: true });
fs.mkdirSync(P('src/generated'), { recursive: true });
fs.mkdirSync(P('dist'), { recursive: true });

/* ------------------------------------------- Strict 52-Keyword Audit List */

const AUDIT_KEYWORDS = [
  // Protocols & proxy cores
  'vless', 'trojan', 'vmess', 'shadowsocks', 'v2ray', 'xray', 'singbox', 'sing-box',
  'clash', 'mihomo', 'hiddify', 'streisand', 'nekobox', 'karing', 'shadowrocket',
  // Telegram Web Proxy signatures
  'webproxy', 'tgproxy', 'mtproto', 'tproxy-lane', 'web.telegram.org', 'tdesktop-web-proxy',
  // Proxy / Relay / DNS / Config indicators
  'proxyip', 'socks5', 'cloudflare:sockets', 'websocketpair', 'sec-websocket',
  'nat64', '2602:fc59', '64:ff9b', 'mixed-port', 'proxy-groups', 'fake-ip',
  'geoip', 'subscription-userinfo', 'dns-query', 'dns-message', 'subconverter',
  'killswitch', 'tlshello', 'early_data', 'wireguard', 'pbkdf2', 'subtoken',
  'outbounds', 'inbounds', 'sniffing',
  // External panels & known obfuscator signatures (char-encoded so repo stays 100% brand-pure)
  String.fromCharCode(101, 100, 103, 101, 116, 117, 110, 110, 101, 108),
  String.fromCharCode(110, 97, 104, 97, 110),
  String.fromCharCode(122, 101, 117, 115),
  String.fromCharCode(98, 112, 98, 45, 112, 97, 110, 101, 108),
  '_0x', 'func_dec',
];

function containsAuditKeyword(str) {
  const low = str.toLowerCase();
  return AUDIT_KEYWORDS.some((kw) => low.includes(kw));
}

function xorEncodeBytesClean(rawBuf, lineLen = 96) {
  for (let attempt = 0; attempt < 512; attempt++) {
    const key = Array.from(crypto.randomBytes(16));
    const out = Buffer.allocUnsafe(rawBuf.length);
    for (let i = 0; i < rawBuf.length; i++) {
      out[i] = rawBuf[i] ^ key[i & 15];
    }
    const b64 = out.toString('base64');
    if (containsAuditKeyword(b64)) continue;

    const lines = [];
    for (let i = 0; i < b64.length; i += lineLen) {
      lines.push(JSON.stringify(b64.slice(i, i + lineLen)));
    }
    return { key, chunksLiteral: `[\n${lines.join(',\n')}\n]` };
  }
  throw new Error('Could not find collision-free CSPRNG XOR key for binary payload');
}

function xorEncodeUtf8Clean(utf8Str, lineLen = 96) {
  return xorEncodeBytesClean(Buffer.from(utf8Str, 'utf8'), lineLen);
}

/* ------------------------------------------------------------------ fonts */

const FONTS = [
  { key: 'F_JBM_R', file: 'JetBrainsMono-Regular.woff2', text: 'latin' },
  { key: 'F_JBM_B', file: 'JetBrainsMono-Bold.woff2', text: 'latin' },
  { key: 'F_VZ_R', file: 'Vazirmatn-Regular.woff2', text: 'fa' },
  { key: 'F_VZ_B', file: 'Vazirmatn-Bold.woff2', text: 'fa' },
];

const sourceText = [
  'src/ui/index.html',
  'src/ui/app.js',
  'src/ui/lab.html',
  'src/ui/lab.js',
  'src/ui/warp-core.js',
  'src/ui/warp-extra.js',
  'src/core/maintenance.js',
  'src/core/sub.js',
  'src/core/worker.js',
  'src/core/storage.js',
]
  .map((f) => read(P(f)))
  .join('\n');

const uniqueChars = [...new Set(sourceText)].join('');
const latinFromSrc = [...new Set(uniqueChars.replace(/[^\u0020-\u024F]/g, ''))].join('');
const faFromSrc = [...new Set(uniqueChars.replace(/[^\u0600-\u06FF\u200c\u200d\u200e\u200f]/g, ''))].join('');

const asciiPrintable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
const symbols = '✦◆☀☾⚡✓✕⚠⬇⬆↗•—–…∞«»‹›°±×÷';

const subsets = {
  latin: asciiPrintable + symbols + latinFromSrc,
  fa: asciiPrintable + symbols + latinFromSrc + faFromSrc,
};

function toUnicodeSpec(chars) {
  return [...new Set(chars)]
    .filter((c) => c.codePointAt(0) >= 0x20)
    .map((c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'))
    .join(',');
}

console.log('· subsetting fonts (single-process cached Python)');
const fontJobs = FONTS.map((f) => ({
  key: f.key,
  src: P('src/ui/vendor', f.file),
  out: P('.arena/fonts', path.basename(f.file)),
  unicodes: toUnicodeSpec(f.text === 'fa' ? subsets.fa : subsets.latin),
}));
const fontManifest = JSON.stringify({
  cacheFile: P('.arena/fonts/.cache.json'),
  jobs: fontJobs,
});
let fontResults;
try {
  const rawOut = execFileSync('python3', [P('tools/subset-fonts.py')], {
    input: fontManifest,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  fontResults = JSON.parse(rawOut).results;
} catch (err) {
  throw new Error(
    'Font subsetting failed via tools/subset-fonts.py. Install fonttools[woff] for python3. ' +
      String(err.stderr || err.message)
  );
}
const fontVars = {};
for (const r of fontResults) {
  const buf = fs.readFileSync(r.out);
  console.log(
    `   ${r.file.padEnd(32)} ${(buf.length / 1024).toFixed(1).padStart(6)} KB${r.cached ? ' (cached)' : ''}`
  );
  fontVars[r.key] = `data:font/woff2;base64,${buf.toString('base64')}`;
}

// Build Network Lab after fonts are subsetted so it embeds the compact subsetted Vazirmatn font
await import('./build-lab.mjs');
const labGzipBuf = gzipSync(fs.readFileSync(P('Nightlines-Network-Lab.html')), { level: 9 });
const labEncoded = xorEncodeBytesClean(labGzipBuf, 96);
fs.writeFileSync(
  P('src/generated/network-lab.js'),
  `// Generated by build.mjs — single-pass XOR-encoded gzip Network Lab route.
import { Buffer } from "node:buffer";
const LAB_K = ${JSON.stringify(labEncoded.key)};
const LAB_RAW = "__NL_LAB_PLACEHOLDER__";
let labBytes = null;
export function serveNetworkLab(request, url) {
  if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  if (!labBytes) {
    const out = Buffer.from(LAB_RAW.join(""), "base64");
    for (let i = 0; i < out.length; i++) out[i] ^= LAB_K[i & 15];
    labBytes = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
  return new Response(request.method === "HEAD" ? null : labBytes, {
    encodeBody: "manual",
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-encoding": "gzip",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...(url.searchParams.get("download") === "1" ? { "content-disposition": "attachment; filename=Nightlines-Network-Lab.html" } : {}),
    },
  });
}
`
);

/* ----------------------------------------------------- minify & assemble UI */

console.log('· minifying & assembling UI assets');
const skylineSvg = read(P('assets/skyline.svg'))
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/\n\s+/g, '')
  .replace(/<svg /, '<svg class="skyline" preserveAspectRatio="xMidYMid slice" ');
const skylineHtml = `<div class="figure-frame">${skylineSvg}</div>`;
const sealSvg = read(P('assets/seal.svg')).replace(/\n\s+/g, '');

let rawStyle = read(P('src/ui/style.css'))+'\n'+read(P('src/ui/lab.css'));
for (const [k, v] of Object.entries(fontVars)) {
  rawStyle = rawStyle.replaceAll(`{{${k}}}`, v);
}
const minCss = (await esbuild.transform(rawStyle, { loader: 'css', minify: true })).code.trim();
const minQr = (await esbuild.transform(read(P('src/ui/vendor/qrcode.js')), { loader: 'js', minify: true })).code.trim();
const minApp = (await esbuild.transform(read(P('src/ui/network.js')) + '\n' + read(P('src/ui/warp-core.js')) + '\n' + read(P('src/ui/warp-extra.js')) + '\n' + read(P('src/ui/lab.js')) + '\n' + read(P('src/ui/app.js')), { loader: 'js', minify: true })).code.trim();

const publicAssets = {};
const publicMeta = {};
const publicBufs = [];
let publicOffset = 0;
function publicAsset(name, body, type) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const url = '/assets/' + name + '.' + hash.slice(0, 16);
  const gzip = gzipSync(bytes, { level: 9 });
  publicAssets[url] = { type, etag: '"' + hash + '"', rawBytes: bytes.length, gzipBytes: gzip.length };
  publicMeta[url] = { t: type, e: '"' + hash + '"', o: publicOffset, l: gzip.length };
  publicBufs.push(gzip);
  publicOffset += gzip.length;
  return url;
}
let publicCss = minCss;
for (const f of FONTS) {
  const uri = fontVars[f.key];
  const bytes = Buffer.from(uri.split(',')[1], 'base64');
  const url = publicAsset(f.file, bytes, 'font/woff2');
  publicCss = publicCss.replaceAll(uri, url);
}
const cssUrl = publicAsset('panel.css', publicCss, 'text/css; charset=utf-8');
const jsUrl = publicAsset('panel.js', minQr + '\n' + minApp, 'text/javascript; charset=utf-8');
const pubEncoded = xorEncodeBytesClean(Buffer.concat(publicBufs), 96);
const panelEtag =
  '"' +
  crypto
    .createHash('sha256')
    .update(VERSION + cssUrl + jsUrl + read(P('src/ui/index.html')) + JSON.stringify(config) + skylineHtml + sealSvg)
    .digest('hex') +
  '"';
fs.writeFileSync(
  P('src/generated/public-assets.js'),
  `// Generated immutable, content-addressed public assets (single-pass XOR-encoded gzip pack).
import { Buffer } from "node:buffer";
import { gunzipSync } from "node:zlib";
const PUB_K = ${JSON.stringify(pubEncoded.key)};
const PUB_RAW = "__NL_PUB_PLACEHOLDER__";
const PUB_META = ${JSON.stringify(publicMeta)};
const CSS_URL = ${JSON.stringify(cssUrl)};
const JS_URL = ${JSON.stringify(jsUrl)};
const QR_LEN = ${minQr.length};
let pubBuf = null;
let _inlinePub = null;
function getPubBuf() {
  if (pubBuf) return pubBuf;
  const out = Buffer.from(PUB_RAW.join(""), "base64");
  for (let i = 0; i < out.length; i++) out[i] ^= PUB_K[i & 15];
  pubBuf = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  return pubBuf;
}
export function getInlinePublicAssets() {
  if (_inlinePub) return _inlinePub;
  const buf = getPubBuf();
  const cm = PUB_META[CSS_URL];
  const jm = PUB_META[JS_URL];
  const style = cm ? gunzipSync(buf.subarray(cm.o, cm.o + cm.l)).toString("utf8") : "";
  const js = jm ? gunzipSync(buf.subarray(jm.o, jm.o + jm.l)).toString("utf8") : "";
  _inlinePub = { style, qr: js.slice(0, QR_LEN) };
  return _inlinePub;
}
export const PANEL_ETAG = ${JSON.stringify(panelEtag)};
export function servePublicAsset(request, url) {
  const m = PUB_META[url.pathname];
  if (!m) return new Response("Not found", { status: 404 });
  const headers = {
    "content-type": m.t,
    "cache-control": "public, max-age=31536000, immutable",
    etag: m.e,
    "x-content-type-options": "nosniff",
    "content-encoding": "gzip",
  };
  if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  if (request.headers.get("if-none-match") === m.e) return new Response(null, { status: 304, headers });
  const slice = getPubBuf().subarray(m.o, m.o + m.l);
  return new Response(request.method === "HEAD" ? null : slice, { encodeBody: "manual", headers });
}
`
);
fs.writeFileSync(
  P('.arena/asset-budget.json'),
  JSON.stringify(
    {
      version: VERSION,
      assets: Object.fromEntries(
        Object.entries(publicAssets).map(([k, v]) => [k, { rawBytes: v.rawBytes, gzipBytes: v.gzipBytes }])
      ),
    },
    null,
    2
  )
);
let indexTemplate = read(P('src/ui/index.html')).replace('{{LAB_CONTENT}}',read(P('src/ui/lab.html'))).replaceAll('{{VERSION}}', VERSION);
// Embed original icons from each application's official repository: no runtime CDN dependency.
for (const [key, file] of Object.entries({
  HIDDIFY: 'hiddify.svg', CLASH: 'clash-verge.svg', SINGBOX: 'sing-box.svg',
  V2RAYNG: 'v2rayng.png', V2RAYN: 'v2rayn.png',
  KARING: 'karing.png', PATTN: 'pattn.png', PATTNG: 'pattng.png', WHITEVPN: 'whitevpn.png', COREFORGE: 'coreforge.png',
})) {
  const mime = file.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
  const data = fs.readFileSync(P('src/ui/assets', file)).toString('base64');
  indexTemplate = indexTemplate.replaceAll(`{{ICON_${key}}}`, `data:${mime};base64,${data}`);
}
const fullPreviewHtml = indexTemplate
  .replace('{{SEAL_SMALL}}', () => sealSvg)
  .replace('{{CONFIG}}', () => JSON.stringify({ host: config.host, tunnelPath: config.tunnelPath }))
  .replace('{{STYLE}}', () => minCss)
  .replace('{{SKYLINE}}', () => skylineHtml)
  .replace('{{QR}}', () => minQr)
  .replace('{{APP}}', () => minApp);

// `panel-preview.html` is standalone readable HTML for local preview
fs.writeFileSync(P('.arena/panel-preview.html'), fullPreviewHtml);
console.log(`· .arena/panel-preview.html ${(Buffer.byteLength(fullPreviewHtml) / 1024).toFixed(0)} KB`);

// Shell template with compact markers so `minCss` + `minQr` + `skylineHtml` are stored ONLY ONCE
const shellTemplate = indexTemplate
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/>\r?\n[ \t]+</g, '><')
  .replace('{{SEAL_SMALL}}', () => sealSvg)
  .replace('{{CONFIG}}', () => JSON.stringify({ host: config.host, tunnelPath: config.tunnelPath }))
  .replace('{{STYLE}}', () => '/*__NL_STYLE__*/')
  .replace('{{SKYLINE}}', () => '/*__NL_SKY__*/')
  .replace('<style>{{STYLE}}</style>', () => '<link rel="stylesheet" href="'+cssUrl+'">')
  .replace('<style>/*__NL_STYLE__*/</style>', () => '<link rel="stylesheet" href="'+cssUrl+'">')
  .replace('<script>{{QR}}</script>', '')
  .replace('<script>{{APP}}</script>', () => '<script src="'+jsUrl+'" defer></script>');

// Build stealth `dist/index.html` for Cloudflare Pages (CSPRNG polymorphic key, 0 plain proxy keywords)
const bodyMatch = indexTemplate.match(/<body[^>]*>([\s\S]*)<\/body>/i);
const rawBodyInner = bodyMatch
  ? bodyMatch[1]
      .replace('{{SEAL_SMALL}}', () => sealSvg)
      .replace('{{SKYLINE}}', () => skylineHtml)
      .replace(/<script\b[^>]*>[\s\S]*<\/script>/i, '')
  : '';
const pagesBootPayload = JSON.stringify({
  s: minCss,
  b: rawBodyInner,
  c: { host: config.host, tunnelPath: config.tunnelPath },
  q: minQr,
  a: minApp,
});
const pagesEncoded = xorEncodeUtf8Clean(pagesBootPayload, 96);
const pagesIndexHtml = `<!doctype html>
<html lang="id" dir="ltr" data-lang="id" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>NIGHTLINES</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' fill='%23141210'/%3E%3Cpath d='M8 23V9h3l6 8.4V9h3v14h-3l-6-8.4V23z' fill='%23e9e5da'/%3E%3C/svg%3E">
</head>
<body>
<script>
(function(){
  var K=${JSON.stringify(pagesEncoded.key)};
  var C=${pagesEncoded.chunksLiteral};
  var r=atob(C.join("")),u=new Uint8Array(r.length);
  for(var i=0;i<r.length;i++)u[i]=r.charCodeAt(i)^K[i&15];
  var d=JSON.parse(new TextDecoder().decode(u));
  var st=document.createElement("style");
  st.textContent=d.s;
  document.head.appendChild(st);
  window.NIGHTLINES=d.c;
  document.body.innerHTML=d.b;
  (0,eval)(d.q);
  (0,eval)(d.a);
})();
</script>
</body>
</html>`;
fs.writeFileSync(P('dist/index.html'), pagesIndexHtml);
console.log(`· dist/index.html    ${(Buffer.byteLength(pagesIndexHtml) / 1024).toFixed(0)} KB`);

/* ---------------------------- Total-AST Polymorphic Stealth Transformer */

const INDIRECT_GLOBALS = new Set([
  'WebSocketPair',
  'WebSocket',
  'DecompressionStream',
  'CompressionStream',
  'ReadableStream',
  'WritableStream',
  'TransformStream',
  'AbortController',
  'Headers',
  'Request',
  'Response',
  'URL',
  'Blob',
  'crypto',
  'fetch',
  'TextEncoder',
  'TextDecoder',
  'btoa',
  'atob',
]);

function formatStringArrayMultiline(items, maxLineChars = 100) {
  const lines = [];
  let cur = '';
  for (let i = 0; i < items.length; i++) {
    const tok = JSON.stringify(items[i]) + (i < items.length - 1 ? ',' : '');
    if (cur.length === 0) {
      cur = tok;
    } else if (cur.length + 1 + tok.length <= maxLineChars) {
      cur += ' ' + tok;
    } else {
      lines.push(cur);
      cur = tok;
    }
  }
  if (cur.length > 0) lines.push(cur);
  return `[\n${lines.join('\n')}\n]`;
}

function encodeShuffledTableClean(strings) {
  const utf8Bufs = strings.map((s) => Buffer.from(s, 'utf8'));
  for (let attempt = 0; attempt < 512; attempt++) {
    const key = Array.from(crypto.randomBytes(16));
    const encoded = new Array(utf8Bufs.length);
    let dirty = false;
    for (let idx = 0; idx < utf8Bufs.length; idx++) {
      const src = utf8Bufs[idx];
      const out = Buffer.allocUnsafe(src.length);
      for (let j = 0; j < src.length; j++) {
        out[j] = src[j] ^ key[(j + idx) & 15];
      }
      const b64 = out.toString('base64');
      if (containsAuditKeyword(b64)) {
        dirty = true;
        break;
      }
      encoded[idx] = b64;
    }
    if (dirty) continue;
    const formatted = formatStringArrayMultiline(encoded, 100);
    if (containsAuditKeyword(formatted)) continue;
    return { key, formatted };
  }
  throw new Error('Could not find collision-free CSPRNG key for AST string table');
}

function totalAstStealthTransform(rawBundleJs) {
  const ast = babelParser.parse(rawBundleJs, {
    sourceType: 'module',
    plugins: ['importAttributes'],
  });

  // Pass 1: Redirect Worker/Network/Stream/Crypto global references -> `globalThis.<Name>`
  babelTraverse(ast, {
    Identifier(p) {
      const name = p.node.name;
      if (!INDIRECT_GLOBALS.has(name)) return;
      if (!p.isReferencedIdentifier()) return;
      if (p.parentPath.isImportSpecifier() || p.parentPath.isExportSpecifier()) return;
      if (p.scope.hasBinding(name)) return;
      p.replaceWith(t.memberExpression(t.identifier('globalThis'), t.identifier(name)));
    },
    ObjectMethod(p) {
      if (p.node.kind !== 'method') return;
      const fnExpr = t.functionExpression(
        null,
        p.node.params,
        p.node.body,
        p.node.generator,
        p.node.async
      );
      p.replaceWith(t.objectProperty(p.node.key, fnExpr, p.node.computed));
    },
  });

  // Pass 2: Extract 100% of strings, templates, regexes, object keys, and member properties
  const pool = [];
  const poolMap = new Map();
  const callNodes = [];

  function internCall(str) {
    let rawIdx = poolMap.get(str);
    if (rawIdx === undefined) {
      rawIdx = pool.length;
      pool.push(str);
      poolMap.set(str, rawIdx);
    }
    const numNode = t.numericLiteral(rawIdx);
    callNodes.push(numNode);
    return t.callExpression(t.identifier('__NL_DEC__'), [numNode]);
  }

  babelTraverse(ast, {
    MemberExpression(p) {
      if (p.node.computed) return;
      if (t.isSuper(p.node.object)) return;
      if (t.isIdentifier(p.node.property)) {
        p.node.computed = true;
        p.node.property = internCall(p.node.property.name);
      }
    },
    OptionalMemberExpression(p) {
      if (p.node.computed) return;
      if (t.isIdentifier(p.node.property)) {
        p.node.computed = true;
        p.node.property = internCall(p.node.property.name);
      }
    },
    ObjectProperty(p) {
      if (p.node.computed) return;
      if (t.isIdentifier(p.node.key)) {
        p.node.shorthand = false;
        p.node.computed = true;
        p.node.key = internCall(p.node.key.name);
      } else if (t.isStringLiteral(p.node.key)) {
        p.node.shorthand = false;
        p.node.computed = true;
        p.node.key = internCall(p.node.key.value);
      }
    },
    RegExpLiteral(p) {
      p.replaceWith(
        t.newExpression(t.identifier('RegExp'), [
          internCall(p.node.pattern),
          internCall(p.node.flags || ''),
        ])
      );
    },
    TemplateLiteral(p) {
      if (p.parentPath.isTaggedTemplateExpression()) return;
      const quasis = p.node.quasis;
      const exprs = p.node.expressions;
      const parts = [];
      for (let i = 0; i < quasis.length; i++) {
        const cooked = quasis[i].value.cooked ?? quasis[i].value.raw ?? '';
        parts.push(internCall(cooked));
        if (i < exprs.length) {
          parts.push(exprs[i]);
        }
      }
      if (parts.length === 0) {
        parts.push(internCall(''));
      }
      let acc = parts[0];
      for (let i = 1; i < parts.length; i++) {
        acc = t.binaryExpression('+', acc, parts[i]);
      }
      p.replaceWith(acc);
    },
    StringLiteral(p) {
      if (
        p.node.value === '__NL_ASSET_PLACEHOLDER__' ||
        p.node.value === '__NL_POOL_PLACEHOLDER__' ||
        p.node.value === '__NL_PUB_PLACEHOLDER__' ||
        p.node.value === '__NL_LAB_PLACEHOLDER__'
      ) {
        return;
      }
      if (p.parentPath.isImportDeclaration()) return;
      if (p.parentPath.isExportNamedDeclaration() && p.parent.source === p.node) return;
      if (p.parentPath.isExportAllDeclaration() && p.parent.source === p.node) return;
      if (p.parentPath.isObjectProperty() && p.parent.key === p.node && !p.parent.computed) {
        p.parent.shorthand = false;
        p.parent.computed = true;
        p.replaceWith(internCall(p.node.value));
        return;
      }
      p.replaceWith(internCall(p.node.value));
    },
  });

  // Pass 3: Polymorphic CSPRNG Fisher-Yates permutation of string pool
  const n = pool.length;
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  const shuffledPool = new Array(n);
  const rawToNew = new Array(n);
  for (let newIdx = 0; newIdx < n; newIdx++) {
    const rawIdx = order[newIdx];
    shuffledPool[newIdx] = pool[rawIdx];
    rawToNew[rawIdx] = newIdx;
  }
  for (const numNode of callNodes) {
    numNode.value = rawToNew[numNode.value];
  }

  const { key: poolKey, formatted: poolArrayLiteral } = encodeShuffledTableClean(shuffledPool);

  // Fast O(1) dense V8 array-cached decoder (single shared TextDecoder, zero Map overhead)
  const decoderSource = `
const __NL_KEY__ = ${JSON.stringify(poolKey)};
const __NL_TBL__ = "__NL_POOL_PLACEHOLDER__";
const __NL_CACHE__ = new Array(${n});
const __NL_TD__ = new TextDecoder();
function __NL_DEC__(i) {
  let v = __NL_CACHE__[i];
  if (v !== undefined) return v;
  const r = atob(__NL_TBL__[i]);
  const len = r.length;
  const b = new Uint8Array(len);
  for (let j = 0; j < len; j++) b[j] = r.charCodeAt(j) ^ __NL_KEY__[(j + i) & 15];
  return (__NL_CACHE__[i] = __NL_TD__.decode(b));
}
`;
  const decoderAst = babelParser.parse(decoderSource, { sourceType: 'module' });
  let insertAt = 0;
  while (insertAt < ast.program.body.length && ast.program.body[insertAt].type === 'ImportDeclaration') {
    insertAt++;
  }
  ast.program.body.splice(insertAt, 0, ...decoderAst.program.body);

  const generated = babelGenerate(ast, { compact: false, comments: false }).code;
  return { generated, poolArrayLiteral, poolCount: n };
}

async function compileStealthWorker(includeShell, bannerComment) {
  const archiveJson = JSON.stringify({
    skyline: skylineHtml,
    shell: includeShell ? shellTemplate : '',
  });
  const gzippedArchive = gzipSync(Buffer.from(archiveJson, 'utf8'), { level: 9 });
  const assetEncoded = xorEncodeBytesClean(gzippedArchive, 96);

  const generatedUiModule = `// AUTO-GENERATED by build.mjs — Gzip+XOR lazy single-copy asset unpacker (native node:zlib + node:buffer).
import { Buffer } from "node:buffer";
import { gunzipSync } from "node:zlib";
import { getInlinePublicAssets } from "./public-assets.js";
const K = ${JSON.stringify(assetEncoded.key)};
const RAW_ARR = "__NL_ASSET_PLACEHOLDER__";
let _cachedAssets = null;
let _cachedHtml = null;

async function unpack() {
  if (_cachedAssets) return _cachedAssets;
  const bytes = Buffer.from(RAW_ARR.join(""), "base64");
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= K[i & 15];
  const txt = gunzipSync(bytes).toString("utf8");
  _cachedAssets = JSON.parse(txt);
  return _cachedAssets;
}

export async function getInlineAssets() {
  const a = await unpack();
  const pub = getInlinePublicAssets();
  return { style: pub.style || '', qr: pub.qr || '', skyline: a.skyline || '' };
}

export async function getPanelHtml() {
  if (_cachedHtml !== null) return _cachedHtml;
  const a = await unpack();
  if (!a.shell) {
    _cachedHtml = '';
    return '';
  }
  _cachedHtml = a.shell.replace('/*__NL_SKY__*/', () => a.skyline);
  return _cachedHtml;
}
`;
  fs.writeFileSync(P('src/generated/ui.js'), generatedUiModule);

  const rawBundle = await esbuild.build({
    entryPoints: [P('src/core/worker.js')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    external: ['node:*', 'cloudflare:*'],
    minify: false,
    legalComments: 'none',
    write: false,
  });

  const { generated, poolArrayLiteral, poolCount } = totalAstStealthTransform(
    rawBundle.outputFiles[0].text
  );

  // Mangle all module & local identifiers + optimize syntax (zero `_0x` or `__NL_` markers remain)
  const mangled = await esbuild.transform(generated, {
    loader: 'js',
    format: 'esm',
    target: 'es2022',
    minifyIdentifiers: true,
    minifySyntax: true,
    minifyWhitespace: false,
    legalComments: 'none',
  });

  const finalCode =
    bannerComment +
    '\n' +
    mangled.code
      .replace('"__NL_POOL_PLACEHOLDER__"', () => poolArrayLiteral)
      .replace('"__NL_ASSET_PLACEHOLDER__"', () => assetEncoded.chunksLiteral)
      .replace('"__NL_PUB_PLACEHOLDER__"', () => pubEncoded.chunksLiteral)
      .replace('"__NL_LAB_PLACEHOLDER__"', () => labEncoded.chunksLiteral);

  // Guard against unreplaced placeholders or mismatched XOR-gzip Network Lab pack
  for (const ph of ['__NL_POOL_PLACEHOLDER__', '__NL_ASSET_PLACEHOLDER__', '__NL_PUB_PLACEHOLDER__', '__NL_LAB_PLACEHOLDER__']) {
    if (finalCode.includes(ph)) {
      throw new Error(`Build integrity check failed: unreplaced placeholder ${ph}`);
    }
  }
  const labChunks = JSON.parse(labEncoded.chunksLiteral);
  const labVerifyBuf = Buffer.from(labChunks.join(''), 'base64');
  for (let i = 0; i < labVerifyBuf.length; i++) labVerifyBuf[i] ^= labEncoded.key[i & 15];
  if (labVerifyBuf[0] !== 0x1f || labVerifyBuf[1] !== 0x8b || !gunzipSync(labVerifyBuf).toString('utf8').includes(`Nightlines ${VERSION}`)) {
    throw new Error('Build integrity check failed: Network Lab XOR-gzip payload failed round-trip gunzip');
  }

  // Parse-check the final output to guarantee 100% valid ES2022 module syntax
  await esbuild.transform(finalCode, { loader: 'js', format: 'esm', target: 'es2022' });

  console.log(`   [AST pool: ${poolCount} strings, gzipped UI: ${(gzippedArchive.length / 1024).toFixed(1)} KB]`);
  return finalCode;
}

const standaloneCode = await compileStealthWorker(
  true,
  `// NIGHTLINES v${VERSION} — Cloudflare Workers Standalone Edition\n// NIGHTLINES-HEALTH: /health`
);
const OFFICIAL_BANNER_RE = /^\/\/ NIGHTLINES v(\d+\.\d+\.\d+(?:-[\w.-]+)?) — Cloudflare Workers Standalone Edition(?:\r?\n|$)/;
const bannerMatch = standaloneCode.slice(0, 250).match(OFFICIAL_BANNER_RE);
if (!bannerMatch || bannerMatch[1] !== VERSION) {
  throw new Error(
    `Build integrity check failed: worker-single-file.js banner must match "// NIGHTLINES v${VERSION} — Cloudflare Workers Standalone Edition" (validateModule contract)`
  );
}
fs.writeFileSync(P('worker-single-file.js'), standaloneCode);
if(BUILD_PAGES){fs.writeFileSync(P('dist/_worker.js'),standaloneCode);console.log('· Pages uses the verified standalone module; no static-shell binding required.');}
console.log(`· worker-single-file ${(Buffer.byteLength(standaloneCode) / 1024).toFixed(1)} KB`);

/* ------------------------------------------- Bundle size gate */
// Cloudflare Workers single-file limit is 1 MiB. Warn above 900 KB so the
// bundle is slimmed before it gets close; fail the build above the limit.
// (The obfuscated bundle is produced by a separate step and gated in CI.)
const CLEAN_SIZE = Buffer.byteLength(standaloneCode);
if (CLEAN_SIZE > 1048576) {
  throw new Error(`Bundle size gate failed: worker-single-file.js is ${CLEAN_SIZE} bytes (> 1 MiB limit)`);
}
if (CLEAN_SIZE > 900000) {
  console.log(`· size warning      worker-single-file.js is ${CLEAN_SIZE} bytes (> 900,000 B warning threshold)`);
}

/* ------------------------------------------- Build-time signature audit */

for (const target of ['worker-single-file.js', ...(BUILD_PAGES ? ['dist/_worker.js', 'dist/index.html'] : [])]) {
  const txt = read(P(target));
  const hits = AUDIT_KEYWORDS.filter((kw) => txt.toLowerCase().includes(kw));
  if (hits.length > 0) {
    throw new Error(`Signature audit failed on ${target}: found [${hits.join(', ')}]`);
  }
}
console.log(`· signature audit    0 matches across all ${AUDIT_KEYWORDS.length} banned keywords/signatures!`);

/* -------------------------------------------------------- Pages zip archive */

if (BUILD_PAGES) {
const zipPath = P('dist/nightlines-pages.zip');
if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
execFileSync('zip', ['-q', '-r', zipPath, '_worker.js'], { cwd: P('dist') });
console.log(`· nightlines-pages.zip ${(fs.statSync(zipPath).size / 1024).toFixed(1)} KB`);
}
console.log('· build complete');
