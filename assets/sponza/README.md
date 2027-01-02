# Sponza derivative pipeline (#263)

Intel "New Sponza" (CC-BY 4.0) -> web derivative, produced only by
`scripts/sponza-pipeline.py`. Khronos Sponza (CRYENGINE-encumbered) is
never an input, committed, hosted, or hotlinked.

## Run

```sh
python3 scripts/sponza-pipeline.py --fetch --decimate --resize \
  --workdir scratch/sponza --outdir assets/sponza \
  --tri-budget 500000 --tex-max 1024
python3 -m unittest scripts.test_sponza_pipeline
```

The 3.71 GB source zip and extracted source stay in `--workdir` (never
committed). The derivative (`sponza-derivative.gltf` + `.bin` +
`textures/` + `manifest.json`) is delivered as a GitHub release asset,
not a git commit.

## What it does

1. Fetches `https://cdrdv2.intel.com/v1/dl/getContent/830833`, records
   sha256; extracts only the glTF, `.bin`, credits, and `textures/*.png`.
2. Decimates per primitive with meshoptimizer
   `simplifyWithAttributes` via `scripts/sponza-decimate.mjs` (#428):
   QEM edge collapse with TEXCOORD_0/TEXCOORD_1 (weight 2), normal
   (0.5) and tangent (0.25) error in the collapse cost, LockBorder,
   target error min(0.01 relative, 0.02m absolute / primitive extent)
   — a flat relative 0.01 let 16m arch-wall primitives deviate ~16cm
   and chord across the intrados, rendering arches inflated. The old
   position-only vertex clustering snapped
   geometry to representatives and smeared UVs across seams;
   attribute-bucket clustering collapsed sparse surfaces (floor slab
   area 688 -> 463). Meshopt keeps kept-vertex attributes exact and
   preserves area (floor 688 -> 683). Requires node + meshoptimizer
   (packages/engine dependency; run pnpm install first).
   Per-primitive simplification error is logged in the manifest. Primitives with
   <= 1000 tris and the single BLEND material are preserved verbatim.
   The source has no MASK materials (27 OPAQUE, 1 BLEND), so there are
   no alpha-tested cards to drop.
3. Resizes textures over 1024px longest side (PIL); copies the rest.
4. Emits a self-contained glTF + `.bin` (one bufferView per accessor,
   uint32 indices) plus `manifest.json`: source URL, license,
   attribution, input/output hashes, tool versions, transform log,
   before/after counts (meshes, primitives, materials, textures,
   tris, texture MB) and per-primitive decimation log.

## Attribution

> Intel Sponza (2022), Intel Corporation, CC BY 4.0 — commissioned by
> Frank Meinl, sponsored by Anton Kaplanyan. For personal use and
> educational use. Limited commercial use for marketing and print
> purposes.

McGuire's Sponza (CC-BY-3.0) is the documented fallback; assets are
never mixed with the Intel derivative.

## Budgets (proposal, for PM approval)

- Tri budget: 500,000 (source: 3,747,018). Measured: 459,697.
- Texture cap: 1024px longest side (source: 4,096px). Measured:
  1,937 MB -> 119 MB.
- Draw calls unchanged (405 primitives); materials/textures counts
  unchanged (28 / 72). Re-run reproduces identical output hashes.
