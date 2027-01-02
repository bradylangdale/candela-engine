#!/usr/bin/env node
// #442 capture leg (headless): prove the runtime cluster DAG simplify
// error cap on the real staged Sponza asset, per LOD level — not only
// in unit tests. Builds the DAG twice from partitionMeshlets:
//   cap:          buildDagSimplified with NO simplify options, so
//                 simplifyMeshlet applies the absolute cap
//                 min(0.01, 0.02 / extent) over the referenced
//                 positions of each merged range (meshlets.ts #442).
//   unconstrained: explicit { targetRatio: 0.5, targetError: 0 } —
//                 the pre-#442 default; every merged range comes
//                 back unchanged with error 0.
// For each internal node the script recomputes the cap from the
// merged child ranges (same span rule as simplifyMeshlet) and
// reports, per depth level: node count, max measured error, max
// error/cap ratio, and how many nodes carry simplified geometry.
// Gate: cap run simplifies strictly more internal nodes than the
// unconstrained run, every internal error <= 0.01 absolute ceiling
// (the min(0.01, ...) bound), and unconstrained measures error 0
// everywhere (targetError 0 = no bound, ratio-only cut).
// maxErrorOverCap is reported, not gated: node.error is monotone-
// clamped from children, so a parent's error can exceed its own
// (smaller-span) cap while staying under the absolute ceiling.
// Drawn-vs-source is reported via clusterToggleProof on
// the same camera (hall, az 0.6 / polar 1.1 / dist 26, 960x640).
//
//   node scripts/sponza-dag-cap-check.mjs [--input apps/web/sponza/sponza-derivative.gltf]
//       [--report report.json]
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireFromEngine = createRequire(join(root, 'packages/engine/package.json'));
let ts;
try {
  ts = requireFromEngine('typescript');
} catch {
  console.error('sponza-dag-cap-check: typescript not installed (pnpm install first)');
  process.exit(2);
}

function opt(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1 || i + 1 >= process.argv.length) return def;
  return process.argv[i + 1];
}
const input = resolve(opt('input', join(root, 'apps/web/sponza/sponza-derivative.gltf')));
if (!existsSync(input)) {
  // Same self-stage as scripts/sponza-cluster-check.mjs.
  try {
    execFileSync('python3', ['-c', `
import urllib.request, zipfile, pathlib, shutil
url = "https://github.com/bradylangdale/candela-engine/releases/download/sponza-derivative-v1/sponza-derivative.zip"
dst = pathlib.Path("apps/web/sponza")
dst.mkdir(parents=True, exist_ok=True)
tmp = pathlib.Path("apps/web/sponza/_download.zip")
urllib.request.urlretrieve(url, tmp)
with zipfile.ZipFile(tmp) as z: z.extractall(dst)
tmp.unlink()
inner = dst / "sponza"
if inner.is_dir():
    for p in inner.iterdir():
        shutil.move(str(p), str(dst / p.name))
    inner.rmdir()
print("staged sponza asset")
`], { cwd: root, stdio: 'inherit' });
  } catch (err) {
    console.error(`sponza-dag-cap-check: staging failed: ${err.message}`);
  }
}
if (!existsSync(input)) {
  console.error(`sponza-dag-cap-check: input not found: ${input}`);
  process.exit(2);
}

const SOURCES = [
  'packages/engine/src/math.ts',
  'packages/engine/src/bounds.ts',
  'packages/engine/src/gltf.ts',
  'packages/engine/src/meshlets.ts',
];
const parts = ['// GENERATED bundle for scripts/sponza-dag-cap-check.mjs — do not edit.', ''];
for (const rel of SOURCES) {
  const source = readFileSync(join(root, rel), 'utf8');
  const { outputText, diagnostics } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    fileName: rel,
    reportDiagnostics: true,
  });
  const errors = (diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errors.length) {
    console.error(`sponza-dag-cap-check: ${rel}: ${errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\\n')).join('; ')}`);
    process.exit(1);
  }
  parts.push(
    outputText
      .split('\n')
      .filter((line) => !/^import\s+.*from\s+['"]\./.test(line))
      .join('\n'),
  );
}
const tmpDir = join(root, 'packages/engine/.sponza-dag-cap-check-tmp');
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });
const bundlePath = join(tmpDir, 'bundle.mjs');
writeFileSync(bundlePath, parts.join('\n'));
let mod;
try {
  mod = await import(pathToFileURL(bundlePath).href);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

const doc = JSON.parse(readFileSync(input, 'utf8'));
const externalBuffers = {};
for (let i = 0; i < (doc.buffers?.length ?? 0); i++) {
  const buf = doc.buffers[i];
  if (buf.uri && !buf.uri.startsWith('data:')) {
    const p = join(dirname(input), buf.uri);
    if (!existsSync(p)) {
      console.error(`sponza-dag-cap-check: buffer ${i} not found: ${p}`);
      process.exit(2);
    }
    const raw = readFileSync(p);
    externalBuffers[i] = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  }
}
const scene = mod.importGltfScene(JSON.stringify(doc), externalBuffers);
if (scene.meshes.length === 0) {
  console.error('sponza-dag-cap-check: no primitives in asset');
  process.exit(1);
}
// World-space positions + per-material groups — same grouping as
// buildPagedAssetFromGltf / scripts/sponza-cluster-check.mjs.
const positions = [];
const groupByMaterial = new Map();
for (const primitive of scene.meshes) {
  const materialId = primitive.material.name
    ? `mat:${primitive.material.name}`
    : `mat:${primitive.meshIndex}:${primitive.primitiveIndex}`;
  const offset = positions.length;
  const { positions: local, indices } = primitive.geometry;
  for (let v = 0; v < local.length; v += 3) {
    const world = mod.transformPoint(primitive.worldMatrix, [local[v], local[v + 1], local[v + 2]]);
    positions.push([world[0], world[1], world[2]]);
  }
  const remapped = indices.map((idx) => offset + idx);
  const existing = groupByMaterial.get(materialId);
  if (existing) {
    groupByMaterial.set(materialId, { materialId, indices: [...existing.indices, ...remapped] });
  } else {
    groupByMaterial.set(materialId, { materialId, indices: remapped });
  }
}
const groups = [...groupByMaterial.values()];

const meshlets = mod.partitionMeshlets(positions, groups);
if (meshlets.length === 0) {
  console.error('sponza-dag-cap-check: no meshlets');
  process.exit(1);
}
const meshletById = new Map(meshlets.map((m) => [m.id, m]));
const groupById = new Map(groups.map((g) => [g.materialId, g]));

// Leaf meshlets under a node (children precede parents in buildDag
// order, but resolve recursively via the byId map for safety).
function leafMeshlets(node, byId, seen = new Set()) {
  if (node.children.length === 0) {
    const m = node.meshletId ? meshletById.get(node.meshletId) : undefined;
    return m ? [m] : [];
  }
  const out = [];
  for (const childId of node.children) {
    if (seen.has(childId)) continue;
    seen.add(childId);
    const child = byId.get(childId);
    if (child) out.push(...leafMeshlets(child, byId, seen));
  }
  return out;
}
function mergedIndicesFor(node, byId) {
  const group = groupById.get(node.materialId);
  if (!group) return [];
  const merged = [];
  for (const leaf of leafMeshlets(node, byId)) {
    for (let t = 0; t < leaf.triCount; t++) {
      const base = (leaf.triStart + t) * 3;
      merged.push(group.indices[base], group.indices[base + 1], group.indices[base + 2]);
    }
  }
  return merged;
}
function capForIndices(indices) {
  if (indices.length === 0) return 0.01;
  let lo = [Infinity, Infinity, Infinity];
  let hi = [-Infinity, -Infinity, -Infinity];
  for (const idx of indices) {
    const p = positions[idx];
    for (let c = 0; c < 3; c++) {
      lo[c] = Math.min(lo[c], p[c]);
      hi[c] = Math.max(hi[c], p[c]);
    }
  }
  const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  return span > 0 ? Math.min(0.01, 0.02 / span) : 0.01;
}
function depthOf(node, byId, memo = new Map()) {
  if (node.children.length === 0) return 0;
  if (memo.has(node.id)) return memo.get(node.id);
  let d = 0;
  for (const childId of node.children) {
    const child = byId.get(childId);
    if (child) d = Math.max(d, depthOf(child, byId, memo) + 1);
  }
  memo.set(node.id, d);
  return d;
}

async function summarize(label, nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const levels = new Map();
  let simplifiedInternal = 0;
  for (const node of nodes) {
    if (node.children.length === 0) continue;
    const depth = depthOf(node, byId);
    const entry = levels.get(depth) ?? { depth, nodes: 0, maxError: 0, maxErrorOverCap: 0, simplified: 0 };
    entry.nodes++;
    entry.maxError = Math.max(entry.maxError, node.error);
    if (node.simplifiedIndices) {
      simplifiedInternal++;
      entry.simplified++;
    }
    if (label === 'cap') {
      const cap = capForIndices(mergedIndicesFor(node, byId));
      entry.maxErrorOverCap = Math.max(entry.maxErrorOverCap, node.error / cap);
    }
    levels.set(depth, entry);
  }
  return {
    label,
    totalNodes: nodes.length,
    internalNodes: nodes.filter((n) => n.children.length > 0).length,
    simplifiedInternal,
    levels: [...levels.values()].sort((a, b) => a.depth - b.depth),
  };
}

const t0 = performance.now();
const capNodes = await mod.buildDagSimplified(positions, groups, meshlets);
const capSummary = await summarize('cap', capNodes);
const unconstNodes = await mod.buildDagSimplified(positions, groups, meshlets, { targetRatio: 0.5, targetError: 0 });
const unconstSummary = await summarize('unconstrained', unconstNodes);
const proofMs = Math.round(performance.now() - t0);

// Drawn-vs-source on the same hall camera (same as
// scripts/sponza-cluster-check.mjs) — the demo proof's numbers.
const az = 0.6, polar = 1.1, dist = 26;
const target = [0, 2.5, 0];
const eye = [
  target[0] + dist * Math.sin(polar) * Math.cos(az),
  target[1] + dist * Math.cos(polar),
  target[2] + dist * Math.sin(polar) * Math.sin(az),
];
const proj = mod.mat4Perspective(Math.PI / 3, 960 / 640, 0.1, 200);
const vp = mod.mat4Multiply(proj, mod.mat4LookAt(eye, target, [0, 1, 0]));
const frustum = mod.frustumFromMatrix(vp);
const proof = await mod.clusterToggleProof(positions, groups, frustum, {
  cameraPosition: eye,
  fovY: Math.PI / 3,
  viewportHeight: 640,
  errorThresholdPx: 2,
});

const capLevelsOk = capSummary.levels.every((l) => l.maxError <= 0.01);
const unconstZeroError = unconstSummary.levels.every((l) => l.maxError === 0);
const report = {
  ok: capSummary.simplifiedInternal > unconstSummary.simplifiedInternal &&
    capLevelsOk &&
    unconstZeroError &&
    proof.droppedFraction > 0 &&
    proof.on.webgl2.drawnTriangles < proof.off.webgl2.drawnTriangles &&
    proof.on.webgl2.drawnTriangles === proof.on.webgpu.drawnTriangles,
  issue: 442,
  primitives: scene.meshes.length,
  materials: groups.length,
  leafCount: meshlets.length,
  proofMs,
  sourceTriangles: proof.sourceTriangles,
  drawn: {
    webgl2: proof.on.webgl2.drawnTriangles,
    webgpu: proof.on.webgpu.drawnTriangles,
    offWebgl2: proof.off.webgl2.drawnTriangles,
    droppedFraction: proof.droppedFraction,
    maxEmittedErrorPx: proof.maxEmittedError,
  },
  cap: capSummary,
  unconstrained: unconstSummary,
};
const reportPath = opt('report');
if (reportPath) writeFileSync(resolve(reportPath), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
