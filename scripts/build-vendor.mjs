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
await rm(dst, { recursive: true, force: true });
await cp(src, dst, { recursive: true, dereference: true });

async function walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name === 'src') await rm(p, { recursive: true, force: true }); else await walk(p); }
    else if (/\.(map|d\.ts|md|ts)$/.test(e.name)) await rm(p);
  }
}
await walk(dst);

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
      if (/\.[a-z]+$/i.test(spec)) return m; // already has an extension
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
await rewriteImports(dst);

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
await writeFile(resolve(dst, 'rapier_wasm3d.js'), patched);
console.log('vendor rapier3d written to apps/web/vendor/rapier3d');
