import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (...p) => path.join(root, ...p);

fs.mkdirSync(P('src/generated'), { recursive: true });
const font = 'data:font/woff2;base64,' + fs.readFileSync(
  fs.existsSync(P('.arena/fonts/Vazirmatn-Regular.woff2'))
    ? P('.arena/fonts/Vazirmatn-Regular.woff2')
    : P('src/ui/vendor/Vazirmatn-Regular.woff2')
).toString('base64');
const latin = 'data:font/woff2;base64,' + fs.readFileSync(
  fs.existsSync(P('.arena/fonts/JetBrainsMono-Bold.woff2'))
    ? P('.arena/fonts/JetBrainsMono-Bold.woff2')
    : P('src/ui/vendor/JetBrainsMono-Bold.woff2')
).toString('base64');
const css = (await transform(
  fs.readFileSync(P('src/installer/installer-ui.css'), 'utf8')
    .replaceAll('{{FONT}}', font)
    .replaceAll('{{FONT_LATIN}}', latin),
  { loader: 'css', minify: true }
)).code;
const js = (await transform(
  fs.readFileSync(P('src/installer/installer-ui.js'), 'utf8'),
  { loader: 'js', minify: true, target: 'es2022' }
)).code.replace(/<\/script/gi, '<\\/script');
const html = fs.readFileSync(P('src/installer/installer-ui.html'), 'utf8')
  .replace('{{STYLE}}', () => css)
  .replace('{{SCRIPT}}', () => js)
  .replace(/>\s+</g, '><');
fs.writeFileSync(P('src/generated/installer-ui.js'), 'export const INSTALLER_HTML=' + JSON.stringify(html) + ';');
await build({
  entryPoints: [P('src/installer/installer-entry.js')],
  outfile: P('nightlines-installer.js'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  external: ['node:*', 'cloudflare:*'],
  minify: true,
});
console.log('Official auto-installer built; downloads NIGHTLINES directly from official main; no GitHub REST API required.');
