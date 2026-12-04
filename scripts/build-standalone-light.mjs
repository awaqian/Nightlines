#!/usr/bin/env node
/**
 * NIGHTLINES — Zero-Dependency Lightweight Standalone Bundler.
 * Packs src/core/*.js + gzipped UI/Lab assets into a clean, unslopped worker-single-file.js (< 1 MiB).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (...p) => path.join(root, ...p);
const pkg = JSON.parse(fs.readFileSync(P('package.json'), 'utf8'));
const VERSION = pkg.version || '1.4.0';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function b64Chunks(buf, width = 100) {
  const s = buf.toString('base64');
  const out = [];
  for (let i = 0; i < s.length; i += width) out.push(JSON.stringify(s.slice(i, i + width)));
  return '[\n' + out.join(',\n') + '\n]';
}

/* ------------------------------------------- 1. Build Gzipped Asset Modules */

function buildVirtualGeneratedModules() {
  const cssRaw = fs.readFileSync(P('src/ui/style.css'), 'utf8');
  const jsParts = [
    fs.readFileSync(P('src/ui/vendor/qrcode.js'), 'utf8'),
    fs.readFileSync(P('src/ui/network.js'), 'utf8'),
    fs.readFileSync(P('src/ui/warp-core.js'), 'utf8'),
    fs.readFileSync(P('src/ui/warp-extra.js'), 'utf8'),
    fs.readFileSync(P('src/ui/app.js'), 'utf8'),
  ].join('\n;\n');

  const cssHash = sha256Hex(cssRaw).slice(0, 16);
  const jsHash = sha256Hex(jsParts).slice(0, 16);
  const cssUrl = `/assets/panel.css.${cssHash}`;
  const jsUrl = `/assets/panel.js.${jsHash}`;

  const htmlRaw = fs.readFileSync(P('src/ui/index.html'), 'utf8')
    .replace(/\/assets\/panel\.css(?:\.[0-9a-f]+)?/g, cssUrl)
    .replace(/\/assets\/panel\.js(?:\.[0-9a-f]+)?/g, jsUrl);

  const inlineAssets = {};
  const assetsDir = P('src/ui/assets');
  if (fs.existsSync(assetsDir)) {
    for (const f of fs.readdirSync(assetsDir).sort()) {
      const full = path.join(assetsDir, f);
      if (!fs.statSync(full).isFile()) continue;
      const ext = path.extname(f).toLowerCase();
      const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.png' ? 'image/png' : 'application/octet-stream';
      inlineAssets[`/assets/${f}`] = `data:${mime};base64,${fs.readFileSync(full).toString('base64')}`;
    }
  }

  const pubFiles = [
    { url: cssUrl, type: 'text/css; charset=utf-8', buf: Buffer.from(cssRaw, 'utf8') },
    { url: jsUrl, type: 'text/javascript; charset=utf-8', buf: Buffer.from(jsParts, 'utf8') },
  ];
  const pubMeta = {};
  const pubChunks = [];
  let offset = 0;
  for (const pf of pubFiles) {
    const etag = `"${sha256Hex(pf.buf)}"`;
    pubMeta[pf.url] = { t: pf.type, e: etag, o: offset, l: pf.buf.length };
    pubChunks.push(pf.buf);
    offset += pf.buf.length;
  }
  const pubGz = gzipSync(Buffer.concat(pubChunks), { level: 9 });
  const panelEtag = `"${sha256Hex(htmlRaw).slice(0, 24)}"`;

  const publicAssetsSrc = `
import { Buffer } from 'node:buffer';
import { gunzipSync } from 'node:zlib';
const PUB_B64 = ${b64Chunks(pubGz)};
const PUB_META = ${JSON.stringify(pubMeta)};
export const PANEL_ETAG = ${JSON.stringify(panelEtag)};
let _pubBuf = null;
function getPubBuf() {
  if (!_pubBuf) _pubBuf = gunzipSync(Buffer.from(PUB_B64.join(''), 'base64'));
  return _pubBuf;
}
export function getInlinePublicAssets() {
  return { cssUrl: ${JSON.stringify(cssUrl)}, jsUrl: ${JSON.stringify(jsUrl)} };
}
export function servePublicAsset(request, pathname) {
  const m = PUB_META[pathname];
  if (!m) return null;
  if (request.headers.get('if-none-match') === m.e) {
    return new Response(null, { status: 304, headers: { etag: m.e, 'cache-control': 'public, max-age=31536000, immutable' } });
  }
  const slice = getPubBuf().subarray(m.o, m.o + m.l);
  return new Response(request.method === 'HEAD' ? null : slice, {
    status: 200,
    headers: { 'content-type': m.t, etag: m.e, 'cache-control': 'public, max-age=31536000, immutable' },
  });
}
`;

  const uiPackGz = gzipSync(Buffer.from(JSON.stringify({ html: htmlRaw, assets: inlineAssets }), 'utf8'), { level: 9 });
  const uiSrc = `
import { Buffer } from 'node:buffer';
import { gunzipSync } from 'node:zlib';
const UI_B64 = ${b64Chunks(uiPackGz)};
let _uiCache = null;
function unpackUi() {
  if (!_uiCache) _uiCache = JSON.parse(gunzipSync(Buffer.from(UI_B64.join(''), 'base64')).toString('utf8'));
  return _uiCache;
}
export async function getInlineAssets() { return unpackUi().assets; }
export async function getPanelHtml() { return unpackUi().html; }
`;

  const labRaw = fs.readFileSync(P('Nightlines-Network-Lab.html'), 'utf8');
  const labGz = gzipSync(Buffer.from(labRaw, 'utf8'), { level: 9 });
  const labSrc = `
import { Buffer } from 'node:buffer';
import { gunzipSync } from 'node:zlib';
const LAB_B64 = ${b64Chunks(labGz)};
let _labHtml = null;
export function serveNetworkLab(request) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
  if (!_labHtml) _labHtml = gunzipSync(Buffer.from(LAB_B64.join(''), 'base64'));
  return new Response(request.method === 'HEAD' ? null : _labHtml, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}
`;

  return new Map([
    [path.resolve(P('src/generated/public-assets.js')), publicAssetsSrc],
    [path.resolve(P('src/generated/ui.js')), uiSrc],
    [path.resolve(P('src/generated/network-lab.js')), labSrc],
  ]);
}

/* ------------------------------------------- 2. Topological ESM Bundler */

const virtualFiles = buildVirtualGeneratedModules();
const visited = new Set();
const ordered = [];
const modIds = new Map();
const nodeBuiltins = new Map(); // spec -> Set<imported>

function readModule(absPath) {
  return virtualFiles.has(absPath) ? virtualFiles.get(absPath) : fs.readFileSync(absPath, 'utf8');
}

function collectGraph(absPath) {
  if (visited.has(absPath)) return;
  visited.add(absPath);
  const src = readModule(absPath);
  const dir = path.dirname(absPath);

  // Match static import / re-export statements
  const re = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]\s*;?/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const spec = m[1];
    if (spec.startsWith('node:')) continue;
    if (spec.startsWith('.')) {
      const target = path.resolve(dir, spec);
      collectGraph(target);
    }
  }
  modIds.set(absPath, `__m${ordered.length}`);
  ordered.push(absPath);
}

const entry = path.resolve(P('src/core/worker.js'));
collectGraph(entry);

function transformModule(absPath) {
  const dir = path.dirname(absPath);
  let src = readModule(absPath);
  const exportsSet = new Set();
  const reExports = [];
  let hasDefaultExport = false;

  // 1) Handle `import ... from '...'`
  src = src.replace(
    /^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
    (_full, clause, spec) => {
      const cleanClause = clause.trim();
      if (spec.startsWith('node:')) {
        if (!nodeBuiltins.has(spec)) nodeBuiltins.set(spec, new Set());
        const inner = cleanClause.replace(/^\{|\}$/g, '').trim();
        for (const part of inner.split(',')) {
          const p = part.trim();
          if (p) nodeBuiltins.get(spec).add(p);
        }
        return '';
      }
      const depId = modIds.get(path.resolve(dir, spec));
      if (!depId) return _full;
      if (cleanClause.startsWith('{')) {
        const destruct = cleanClause.replace(/\bas\b/g, ':');
        return `const ${destruct} = ${depId};`;
      }
      return `const ${cleanClause} = ${depId}.default;`;
    }
  );

  // 2) Handle `export { a, b as c } from './dep.js'`
  src = src.replace(
    /^export\s+\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
    (_full, list, spec) => {
      const depId = modIds.get(path.resolve(dir, spec));
      for (const item of list.split(',')) {
        const p = item.trim();
        if (!p) continue;
        const [orig, alias] = p.split(/\s+as\s+/).map((s) => s.trim());
        reExports.push(`${alias || orig}: ${depId}.${orig}`);
      }
      return '';
    }
  );

  // 3) Handle `export { a, b as c };`
  src = src.replace(
    /^export\s+\{([\s\S]*?)\}\s*;?/gm,
    (_full, list) => {
      for (const item of list.split(',')) {
        const p = item.trim();
        if (!p) continue;
        const [orig, alias] = p.split(/\s+as\s+/).map((s) => s.trim());
        reExports.push(alias ? `${alias}: ${orig}` : orig);
      }
      return '';
    }
  );

  // 4) Handle `export default ...`
  src = src.replace(/^export\s+default\s+/gm, () => {
    hasDefaultExport = true;
    return 'const __default_export = ';
  });

  // 5) Handle `export (async )?function|class|const|let|var NAME`
  src = src.replace(
    /^export\s+(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
    (_full, decl, name) => {
      exportsSet.add(name);
      return `${decl} ${name}`;
    }
  );

  const returnEntries = [...exportsSet, ...reExports];
  if (hasDefaultExport) returnEntries.push('default: __default_export');

  // Safe line-level whitespace trim (preserves template literals and strings intact)
  src = src.replace(/^[ \t]+\/\/.*$/gm, '').replace(/\n{3,}/g, '\n\n');
  const id = modIds.get(absPath);
  const isAsync = /\bawait\s+import\(/.test(src);
  return isAsync
    ? `const ${id} = await (async () => {\n${src}\nreturn { ${returnEntries.join(', ')} };\n})();\n`
    : `const ${id} = (() => {\n${src}\nreturn { ${returnEntries.join(', ')} };\n})();\n`;
}

const bodyParts = ordered.map(transformModule);

const builtinLines = [];
for (const [spec, syms] of nodeBuiltins.entries()) {
  builtinLines.push(`import { ${[...syms].sort().join(', ')} } from ${JSON.stringify(spec)};`);
}

const entryId = modIds.get(entry);
const output = [
  `// NIGHTLINES v${VERSION} — Cloudflare Workers Standalone Edition`,
  `// NIGHTLINES-HEALTH: /health`,
  ...builtinLines,
  '',
  ...bodyParts,
  `export const NightlinesCoordinator = ${entryId}.NightlinesCoordinator;`,
  `export default ${entryId}.default;`,
  '',
].join('\n');

const outPath = P('worker-single-file.js');
fs.writeFileSync(outPath, output, 'utf8');
const sizeBytes = Buffer.byteLength(output, 'utf8');
const pct = ((sizeBytes / 1048576) * 100).toFixed(1);
console.log(`Built worker-single-file.js: ${sizeBytes.toLocaleString()} bytes (${pct}% of 1 MiB Cloudflare Free Plan limit)`);
if (sizeBytes >= 1048576) {
  console.error('ERROR: bundle exceeds 1 MiB limit!');
  process.exit(1);
}
