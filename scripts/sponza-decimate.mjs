#!/usr/bin/env node
// #428: attribute-aware Sponza decimation via meshoptimizer
// simplifyWithAttributes (QEM edge collapse with UV/normal attribute
// error), replacing position-only vertex clustering which snapped
// geometry to representatives and smeared UVs across seams, and
// attribute-bucket clustering which collapsed sparse-triangle surfaces
// (floor slab area 688 -> 463, black gaps in the hallway capture).
// Protocol: argv meta.json blob.bin out.bin out.json. Meta entries carry
// offsets into blob.bin (positions f32, attributes f32, indices u32);
// output blob is concatenated simplified u32 indices per entry.
import { readFileSync, writeFileSync } from 'node:fs';

let MeshoptSimplifier;
for (const spec of [
  'meshoptimizer',
  new URL('../packages/engine/node_modules/meshoptimizer/index.js', import.meta.url).href,
  new URL('../node_modules/meshoptimizer/index.js', import.meta.url).href,
]) {
  try { ({ MeshoptSimplifier } = await import(spec)); break; } catch { /* next */ }
}
if (!MeshoptSimplifier) {
  console.error('meshoptimizer not found: run pnpm install (packages/engine depends on it)');
  process.exit(2);
}
await MeshoptSimplifier.ready;
const [metaPath, blobPath, outPath, outMetaPath] = process.argv.slice(2);
const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
const buf = readFileSync(blobPath);
const chunks = [];
const results = [];
for (const prim of meta) {
  const pos = new Float32Array(buf.buffer, buf.byteOffset + prim.posOff, prim.verts * 3);
  const attr = new Float32Array(buf.buffer, buf.byteOffset + prim.attrOff, prim.verts * prim.attrStride);
  const idx = new Uint32Array(buf.buffer, buf.byteOffset + prim.idxOff, prim.tris * 3);
  const target = Math.max(3, Math.floor(prim.tris * prim.scale) * 3);
  const [out, error] = MeshoptSimplifier.simplifyWithAttributes(
    idx, pos, 3, attr, prim.attrStride, prim.weights, null,
    target, prim.targetError ?? 0.01, ['LockBorder']);
  chunks.push(Buffer.from(out.buffer, out.byteOffset, out.byteLength));
  results.push({ tris: out.length / 3, error });
}
writeFileSync(outPath, Buffer.concat(chunks));
writeFileSync(outMetaPath, JSON.stringify(results));
