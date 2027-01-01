#!/usr/bin/env node
// #320: offline cluster builder — glTF in, paged cluster asset out.
//
//   node scripts/cluster-builder.mjs --input scene.gltf [--out asset.json]
//       [--max-triangles 128] [--max-meshlets-per-page 32]
//       [--check] [--report report.json]
//
// Transpiles packages/engine/src/{math,bounds,primitives,gltf,meshlets}.ts
// with the TypeScript API (same verbatim-transpile approach as
// scripts/build-engine-web.mjs), strips the cross-module imports, and
// calls `buildPagedAssetFromGltf` — per-material meshlets with bounds +
// normal cone, per-material DAG with monotone error, quantized pools.
// External `.bin` buffers are resolved relative to the input file.
// `--check` validates the built asset with `parsePagedAsset` (round-trip)
// and exits 0/1 without writing the asset; `--out` defaults to
// `<input>.clusters.json` next to the input.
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
const requireFromEngine = createRequire(
  join(root, 'packages/engine/package.json'),
);
let ts;
try {
  ts = requireFromEngine('typescript');
} catch {
  console.error('cluster-builder: typescript not installed (pnpm install first)');
  process.exit(2);
}

function opt(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1 || i + 1 >= process.argv.length) return def;
  return process.argv[i + 1];
}
const flags = new Set(process.argv.filter((a) => a.startsWith('--')));
const input = opt('input');
if (!input) {
  console.error('cluster-builder: --input <scene.gltf> is required');
  process.exit(2);
}
const inputPath = resolve(input);
if (!existsSync(inputPath)) {
  console.error(`cluster-builder: input not found: ${inputPath}`);
  process.exit(2);
}
const outPath = resolve(
  opt('out', `${inputPath}.clusters.json`),
);
const maxTriangles = Number(opt('max-triangles', '128'));
const maxMeshletsPerPage = Number(
  opt('max-meshlets-per-page', '32'),
);
if (!Number.isInteger(maxTriangles) || maxTriangles <= 0) {
  console.error('cluster-builder: --max-triangles must be a positive integer');
  process.exit(2);
}
if (!Number.isInteger(maxMeshletsPerPage) || maxMeshletsPerPage <= 0) {
  console.error(
    'cluster-builder: --max-meshlets-per-page must be a positive integer',
  );
  process.exit(2);
}

// Dependency order: math, bounds, primitives, gltf, meshlets.
// Cross-module imports are stripped; the single external import
// (meshoptimizer, from meshlets.ts) stays — resolution walks up to the
// repo-root node_modules from the temp dir inside the repo.
const SOURCES = [
  'packages/engine/src/math.ts',
  'packages/engine/src/bounds.ts',
  'packages/engine/src/primitives.ts',
  'packages/engine/src/gltf.ts',
  'packages/engine/src/meshlets.ts',
];
const parts = [
  '// GENERATED bundle for scripts/cluster-builder.mjs — do not edit.',
  '',
];
for (const rel of SOURCES) {
  const source = readFileSync(join(root, rel), 'utf8');
  const { outputText, diagnostics } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    fileName: rel,
    reportDiagnostics: true,
  });
  const errors = (diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  if (errors.length) {
    console.error(
      `cluster-builder: ${rel}: ${errors
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
        .join('; ')}`,
    );
    process.exit(1);
  }
  // Strip relative imports (all cross-module deps are concatenated
  // immediately before their consumers); keep the bare `meshoptimizer`
  // import from meshlets.ts.
  const stripped = outputText
    .split('\n')
    .filter((line) => !/^import\s+.*from\s+['"]\./.test(line))
    .join('\n');
  parts.push(stripped);
}

const tmpDir = join(root, 'packages/engine/.cluster-builder-tmp');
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

const doc = JSON.parse(readFileSync(inputPath, 'utf8'));
// Resolve non-data-URI buffers relative to the input file.
const externalBuffers = {};
for (let i = 0; i < (doc.buffers?.length ?? 0); i++) {
  const buf = doc.buffers[i];
  if (buf.uri && !buf.uri.startsWith('data:')) {
    const p = join(dirname(inputPath), buf.uri);
    if (!existsSync(p)) {
      console.error(`cluster-builder: buffer ${i} not found: ${p}`);
      process.exit(2);
    }
    // readFileSync returns a Buffer (a Uint8Array view onto a shared
    // pool) — resolveBuffers expects an ArrayBuffer, so slice out
    // exactly this file's bytes; passing the Buffer itself throws
    // `First argument to DataView constructor must be an ArrayBuffer`
    // at gltf.ts (new DataView(view)).
    const raw = readFileSync(p);
    externalBuffers[i] = raw.buffer.slice(
      raw.byteOffset,
      raw.byteOffset + raw.byteLength,
    );
  }
}

const { asset, report } = mod.buildPagedAssetFromGltf(
  JSON.stringify(doc),
  externalBuffers,
  { maxTriangles, maxMeshletsPerPage },
);
if (flags.has('--check')) {
  // Round-trip through the validator: a bad build fails here.
  const round = mod.parsePagedAsset(JSON.stringify(asset));
  if (JSON.stringify(round) !== JSON.stringify(asset)) {
    console.error('cluster-builder: --check round-trip mismatch');
    process.exit(1);
  }
  console.log(JSON.stringify({ check: true, report }, null, 2));
  process.exit(0);
}
writeFileSync(outPath, JSON.stringify(asset));
const reportPath = opt('report');
if (reportPath) writeFileSync(resolve(reportPath), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ out: outPath, report }, null, 2));
