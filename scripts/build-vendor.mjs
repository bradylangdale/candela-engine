#!/usr/bin/env node
// Regenerate apps/web/vendor/rapier3d/ from the installed
// @dimforge/rapier3d so physics-demo.html can import Rapier as plain
// browser ESM. Chrome 159 headless rejects bare `import * as wasm
// from "*.wasm"` module imports, so rapier_wasm3d.js is patched to
// fetch + WebAssembly.instantiate the .wasm with the glue exports
// as the import object. Run: node scripts/build-vendor.mjs
import { cp, readdir, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const src = resolve(root, 'packages/physics/node_modules/@dimforge/rapier3d');
const dst = resolve(root, 'apps/web/vendor/rapier3d');

async function buildVendor(dstDir) {
  await rm(dstDir, { recursive: true, force: true });
  await cp(src, dstDir, { recursive: true, dereference: true });

  async function walk(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (e.name === 'src') await rm(p, { recursive: true, force: true }); else await walk(p); }
      else if(/\.(map|d\.ts|md|ts)$/.test(e.name)) await rm(p);
    }
  }
  await walk(dstDir);

  // Rewrite bundler-style extensionless relative imports to explicit
  // paths: plain browser ESM on static hosting (GitHub Pages) cannot
  // resolve `from "./exports"` / `from "../dynamics"` (#187).
  async function rewriteImports(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { await rewriteImports(p); continue; }
      if (!e.name.endsWith('.js')) continue;
      const text = await readFile(p, 'utf8');
      const fixed = text.replace(/(from|import)\s+["'](\.\.?\/[^"']+)["']/g, (m, kind, spec) => {
        if(/\.[a-z]+$/i.test(spec)) return m; // already has an extension
        const target = resolve(dir, spec);
        const asFile = target + '.js';
        const asIndex = join(target, 'index.js');
        try { if (existsSync(asFile)) return `${kind} "${spec}.js"`; } catch {}
        try { if (existsSync(asIndex)) return `${kind} "${spec}/index.js"`; } catch {}
        throw new Error(`unresolvable relative import ${spec} in ${p}`);
      });
      if (fixed !== text) await writeFile(p, fixed);
    }
  }
  await rewriteImports(dstDir);

  const patched = `import * as glue from "./rapier_wasm3d_bg.js";
const importObject = { "./rapier_wasm3d_bg.js": {} };
for (const [k, v] of Object.entries(glue)) {
  if (typeof v === "function") importObject["./rapier_wasm3d_bg.js"][k] = v;
}
const wasmModule = await WebAssembly.compileStreaming(
  await fetch(new URL("./rapier_wasm3d_bg.wasm", import.meta.url)));
const instance = await WebAssembly.instantiate(wasmModule, importObject);
glue.__wbg_set_wasm(instance.exports);
export * from "./rapier_wasm3d_bg.js";
`;
  await writeFile(resolve(dstDir, 'rapier_wasm3d.js'), patched);
}

async function compareTrees(a, b, rel = '') {
  const [ea, eb] = await Promise.all([readdir(a, { withFileTypes: true }), readdir(b, { withFileTypes: true })]);
  const names = new Set([...ea.map(e => e.name), ...eb.map(e => e.name)]);
  for (const name of names) {
    const pa = join(a, name), pb = join(b, name), r = rel ? `${rel}/${name}` : name;
    const aEntry = ea.find(e => e.name === name), bEntry = eb.find(e => e.name === name);
    if (!aEntry) throw new Error(`build-vendor: ${r} missing from apps/web/vendor/rapier3d`);
    if (!bEntry) throw new Error(`build-vendor: ${r} not produced by build-vendor.mjs`);
    if (aEntry.isDirectory() !== bEntry.isDirectory()) throw new Error(`build-vendor: ${r} type mismatch`);
    if (aEntry.isDirectory()) await compareTrees(pa, pb, r);
    else {
      // Checked-in vendor files carry CRLF under git autocrlf; compare
      // text files line-ending-normalized, binaries byte-exact.
      const same = /\.wasm$/i.test(name)
        ? (await readFile(pa)).compare(await readFile(pb)) === 0
        : (await readFile(pa)).toString('utf8').replace(/\r\n/g, '\n') === (await readFile(pb)).toString('utf8').replace(/\r\n/g, '\n');
      if (!same) throw new Error(`build-vendor: ${r} is out of sync — run node scripts/build-vendor.mjs`);
    }
  }
}

if (process.argv.includes('--check')) {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const staging = await mkdtemp(join(tmpdir(), 'rapier-check-'));
  await buildVendor(staging);
  await compareTrees(dst, staging);
  await rm(staging, { recursive: true, force: true });
  console.log('build-vendor: apps/web/vendor/rapier3d in sync');
} else {
  await buildVendor(dst);
  console.log('vendor rapier3d written to apps/web/vendor/rapier3d');
}
