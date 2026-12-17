import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DIST = join(ROOT, 'dist');

mkdirSync(DIST, { recursive: true });

// 1. Build MCP Server (Node ESM)
await esbuild.build({
  entryPoints: [join(ROOT, 'src', 'server', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  outfile: join(DIST, 'server.mjs'),
  sourcemap: false,
  logLevel: 'info',
});

// 2. Build Single-File MCP App UI (Three.js + ext-apps SDK bundled inline, zero CDN)
const webResult = await esbuild.build({
  entryPoints: [join(ROOT, 'src', 'web', 'main.ts')],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  charset: 'utf8',
  minify: true,
  write: false,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'info',
});

const cssResult = await esbuild.build({
  entryPoints: [join(ROOT, 'src', 'web', 'styles.css')],
  bundle: true,
  minify: true,
  write: false,
  logLevel: 'info',
});

const jsCode = webResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const cssCode = cssResult.outputFiles[0].text.replace(/<\/style>/gi, '<\\/style>');
const htmlTemplate = readFileSync(join(ROOT, 'src', 'web', 'index.html'), 'utf8');

const finalHtml = htmlTemplate
  .replace('<!--__INLINE_CSS__-->', () => `<style>${cssCode}</style>`)
  .replace('<!--__INLINE_JS__-->', () => `<script type="module">${jsCode}</script>`);

const outHtmlPath = join(DIST, 'app.html');
writeFileSync(outHtmlPath, finalHtml, 'utf8');

// 3. Bundle official Node-side Meshopt & Draco decoder assets into dist/decoders for self-contained unpacking
const decodersDist = join(DIST, 'decoders');
mkdirSync(decodersDist, { recursive: true });
const threeLibs = join(ROOT, 'node_modules', 'three', 'examples', 'jsm', 'libs');
for (const [srcRel, dstName] of [
  ['meshopt_decoder.module.js', 'meshopt_decoder.module.js'],
  [join('draco', 'gltf', 'draco_wasm_wrapper.js'), 'draco_wasm_wrapper.js'],
  [join('draco', 'gltf', 'draco_decoder.wasm'), 'draco_decoder.wasm'],
]) {
  const srcPath = join(threeLibs, srcRel);
  if (existsSync(srcPath)) {
    copyFileSync(srcPath, join(decodersDist, dstName));
  }
}

const htmlSizeKb = (statSync(outHtmlPath).size / 1024).toFixed(1);
const serverSizeKb = (statSync(join(DIST, 'server.mjs')).size / 1024).toFixed(1);
console.log(`Built tripo-studio: dist/server.mjs (${serverSizeKb} KB), dist/app.html (${htmlSizeKb} KB)`);
