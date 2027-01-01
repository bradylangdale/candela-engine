#!/usr/bin/env node
// #388 leg 2: Sponza page cluster-toggle proof — off (whole-primitive)
// vs on (DAG cut) drawn-vs-source, both lanes, on the real staged
// asset. Mirrors scripts/cluster-builder.mjs bundle discipline:
// transpile packages/engine/src/{math,bounds,gltf,meshlets}.ts with
// the TypeScript API, strip cross-module imports, bake every
// primitive into world space (same grouping as
// buildPagedAssetFromGltf), then clusterToggleProof with the demo's
// default hall camera (az 0.6, polar 1.1, dist 26, target
// [0, 2.5, 0], fov PI/3, 960x640 viewport).
//
//   node scripts/sponza-cluster-check.mjs [--input apps/web/sponza/sponza-derivative.gltf]
//       [--threshold-px 2] [--report report.json]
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
  console.error('sponza-cluster-check: typescript not installed (pnpm install first)');
  process.exit(2);
}

function opt(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1 || i + 1 >= process.argv.length) return def;
  return process.argv[i + 1];
}
const input = resolve(opt('input', join(root, 'apps/web/sponza/sponza-derivative.gltf')));
if (!existsSync(input)) {
  // Self-stage the release derivative (same download as
  // scripts/sponza-check.mjs) so the cluster job does not depend on
  // the shared actions/cache sponza-derivative-v1 being warm — a
  // cold-cache first run otherwise fails in ~13s with "input not found".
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
    console.error(`sponza-cluster-check: staging failed: ${err.message}`);
  }
}
if (!existsSync(input)) {
  console.error(`sponza-cluster-check: input not found: ${input} (stage with node scripts/sponza-check.mjs)`);
  process.exit(2);
}
const thresholdPx = Number(opt('threshold-px', '2'));
if (!(thresholdPx > 0)) {
  console.error('sponza-cluster-check: --threshold-px must be > 0');
  process.exit(2);
}

const SOURCES = [
  'packages/engine/src/math.ts',
  'packages/engine/src/bounds.ts',
  'packages/engine/src/gltf.ts',
  'packages/engine/src/meshlets.ts',
];
const parts = ['// GENERATED bundle for scripts/sponza-cluster-check.mjs — do not edit.', ''];
for (const rel of SOURCES) {
  const source = readFileSync(join(root, rel), 'utf8');
  const { outputText, diagnostics } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    fileName: rel,
    reportDiagnostics: true,
  });
  const errors = (diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errors.length) {
    console.error(`sponza-cluster-check: ${rel}: ${errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('; ')}`);
    process.exit(1);
  }
  parts.push(
    outputText
      .split('\n')
      .filter((line) => !/^import\s+.*from\s+['"]\./.test(line))
      .join('\n'),
  );
}
const tmpDir = join(root, 'packages/engine/.sponza-cluster-check-tmp');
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
      console.error(`sponza-cluster-check: buffer ${i} not found: ${p}`);
      process.exit(2);
    }
    const raw = readFileSync(p);
    externalBuffers[i] = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  }
}

const scene = mod.importGltfScene(JSON.stringify(doc), externalBuffers);
if (scene.meshes.length === 0) {
  console.error('sponza-cluster-check: no primitives in asset');
  process.exit(1);
}
// World-space positions + per-material groups — same grouping as
// buildPagedAssetFromGltf (named material merges, unnamed keyed by
// mesh+primitive), so the proof measures the same scene the demo
// renders.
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

// Demo default hall camera (sponza-demo.html: az 0.6, polar 1.1,
// dist 26, target [0, 2.5, 0], perspective PI/3, 960x640).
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

const t0 = performance.now();
const proof = await mod.clusterToggleProof(positions, groups, frustum, {
  cameraPosition: eye,
  fovY: Math.PI / 3,
  viewportHeight: 640,
  errorThresholdPx: thresholdPx,
});
const proofMs = Math.round(performance.now() - t0);

// Tier1 targets (#388 acceptance, ADR §6): <=400k drawn, <=64 draw
// calls — both gate `ok`. clusterToggleProof now defaults to a bounded
// simplify (targetError 0.25), so emitted roots carry real simplified
// ranges: on the default hall camera drawn is 225,165 (51.02% drop,
// max emitted error 0.063 px) — the <=400k target is met. The
// unconstrained default left every root at error 0 and drawn at
// 429,666, which passed `ok` before the drawn gate landed.
const report = {
  ok: proof.droppedFraction > 0 &&
    proof.on.webgl2.drawnTriangles === proof.on.webgpu.drawnTriangles &&
    proof.on.webgl2.drawnTriangles < proof.off.webgl2.drawnTriangles &&
    proof.coveredLeafCount === proof.leafCount &&
    proof.on.webgl2.drawCalls <= 64 &&
    proof.on.webgpu.drawCalls <= 64 &&
    proof.on.webgl2.drawnTriangles <= 400000,
  tier1DrawnTarget: 400000,
  tier1DrawCallsTarget: 64,
  tier1DrawnMet: proof.on.webgl2.drawnTriangles <= 400000,
  tier1DrawCallsMet: proof.on.webgl2.drawCalls <= 64 && proof.on.webgpu.drawCalls <= 64,
  primitives: scene.meshes.length,
  materials: groups.length,
  thresholdPx,
  proofMs,
  sourceTriangles: proof.sourceTriangles,
  leafCount: proof.leafCount,
  drawnDrop: proof.drawnDrop,
  droppedFraction: proof.droppedFraction,
  emittedNodeCount: proof.emittedNodeCount,
  maxEmittedError: proof.maxEmittedError,
  coveredLeafCount: proof.coveredLeafCount,
  off: {
    webgl2: { drawCalls: proof.off.webgl2.drawCalls, totalRanges: proof.off.webgl2.totalRanges, drawnTriangles: proof.off.webgl2.drawnTriangles },
    webgpu: { drawCalls: proof.off.webgpu.drawCalls, totalRanges: proof.off.webgpu.totalRanges, drawnTriangles: proof.off.webgpu.drawnTriangles },
  },
  on: {
    webgl2: { drawCalls: proof.on.webgl2.drawCalls, totalRanges: proof.on.webgl2.totalRanges, drawnTriangles: proof.on.webgl2.drawnTriangles },
    webgpu: { drawCalls: proof.on.webgpu.drawCalls, totalRanges: proof.on.webgpu.totalRanges, drawnTriangles: proof.on.webgpu.drawnTriangles },
  },
};
const reportPath = opt('report');
if (reportPath) writeFileSync(resolve(reportPath), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
