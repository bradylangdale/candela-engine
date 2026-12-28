#!/usr/bin/env node
// #195 (M5-2) Tauri dist staging: build the exact frontendDist tree the
// shell bundles, without touching apps/web.
//   apps/web is served in the repo from the root, so demo.html first
//   tries ../../packages/engine/fixtures/suzanne.gltf and m4-demo.html
//   fetches sibling physics-sandbox.py / light-playground.py. Bundling
//   apps/web alone (frontendDist ../../web) 404s all of them. This
//   copies apps/web verbatim into apps/desktop/dist (gitignored, like
//   the docs build does for _site) and stages the sibling assets next
//   to the pages, so the shell's exact tree is self-contained.
//   node scripts/stage-tauri-dist.mjs [--out <dir>]
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function stageDist(root, out = join(root, 'apps', 'desktop', 'dist')) {
  const web = join(root, 'apps', 'web');
  if (!existsSync(web)) throw new Error(`stage-tauri-dist: no apps/web under ${root}`);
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
  for (const [src, dest] of siblings) {
    const from = join(root, src);
    if (!existsSync(from)) throw new Error(`stage-tauri-dist: missing sibling source ${src}`);
    cpSync(from, join(out, dest));
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const i = process.argv.indexOf('--out');
  const out = stageDist(root, i >= 0 ? resolve(process.argv[i + 1]) : undefined);
  console.log(`staged Tauri dist at ${out}`);
}
