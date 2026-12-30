#!/usr/bin/env node
// #196 (M5-3) Capacitor dist staging: build the exact web tree the
// Android WebView bundles, without touching apps/web. Same sibling
// problem as Tauri (#195): demo.html first tries
// ../../packages/engine/fixtures/suzanne.gltf and m4-demo.html fetches
// sibling physics-sandbox.py / light-playground.py, so bundling
// apps/web alone 404s all of them. This copies apps/web verbatim into
// apps/mobile/www (gitignored) and stages the sibling assets next to
// the pages, so the shell's exact tree is self-contained.
//   node scripts/stage-capacitor-dist.mjs [--out <dir>]
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function stageCapacitorDist(root, out = join(root, 'apps', 'mobile', 'www')) {
  const web = join(root, 'apps', 'web');
  if (!existsSync(web)) throw new Error(`stage-capacitor-dist: no apps/web under ${root}`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(web, out, { recursive: true, filter: (src) =>
    !/(^|\/)node_modules(\/|$)/.test(src) && !src.endsWith('.local') });
  const siblings = [
    ['packages/engine/fixtures/suzanne.gltf', 'suzanne.gltf'],
    ['packages/engine/fixtures/Suzanne.bin', 'Suzanne.bin'],
    ['examples/physics-sandbox.py', 'physics-sandbox.py'],
    ['examples/light-playground.py', 'light-playground.py'],
  ];
  // Capacitor requires an index.html entry point; the shell opens the
  // unchanged M1 demo, so index forwards to demo.html.
  writeFileSync(join(out, 'index.html'),
    '<!doctype html><meta charset="utf-8">' +
    '<meta http-equiv="refresh" content="0; url=demo.html">' +
    '<title>Candela</title><a href="demo.html">Candela demo</a>\n');
  for (const [src, dest] of siblings) {
    const from = join(root, src);
    if (!existsSync(from)) throw new Error(`stage-capacitor-dist: missing sibling source ${src}`);
    cpSync(from, join(out, dest));
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const i = process.argv.indexOf('--out');
  const out = stageCapacitorDist(root, i >= 0 ? resolve(process.argv[i + 1]) : undefined);
  console.log(`staged Capacitor www at ${out}`);
}
