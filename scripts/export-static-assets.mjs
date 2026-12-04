#!/usr/bin/env node
/**
 * Exports static UI assets, client icons, and brand SVGs into `dist/assets/`
 * for zero-invocation edge delivery via Cloudflare Workers Static Assets (`config/wrangler.assets.toml`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist', 'assets');

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return 0;
  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      count += copyDir(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
      count++;
    }
  }
  return count;
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

let total = 0;
total += copyDir(path.join(root, 'src', 'ui', 'assets'), path.join(outDir, 'assets', 'clients'));
total += copyDir(path.join(root, 'assets'), path.join(outDir, 'assets', 'brand'));
total += copyDir(path.join(root, 'src', 'ui', 'vendor'), path.join(outDir, 'assets', 'vendor'));

const headersContent = [
  '/assets/*',
  '  Cache-Control: public, max-age=31536000, immutable',
  '  X-Content-Type-Options: nosniff',
  '',
].join('\n');
fs.writeFileSync(path.join(outDir, '_headers'), headersContent, 'utf8');

console.log(`Exported ${total} static assets + _headers to dist/assets/`);
