# Pooling evidence — #257 follow-up (#283)

Evidence-only residual from #257 / PR #282 (head 9e1e5b2, CI 11/11).
No behaviour change: this file records measured before/after numbers
on the same scene/harness (500 cubes, two colours, 30 frames,
`apps/web/pool-demo.html` + `scripts/pool-check.mjs`), plus
invalidation citations. Headless SwiftShader numbers — not device
claims.

## Before / after

| Metric | Before (fb99dd7^, pre-pooling) | After (main, #282) |
|---|---|---|
| Steady allocations / frame (WebGPU) | 2,500 (1,500 buffers, 500 bind groups, 500 samplers) | 1 (one shared shadow sampler) |
| Warm frame allocations (frame 2) | 2,500 | 1 (pool filled once, then held) |
| Cumulative buffers created (30 frames) | ~45,000 (2,500/frame × 30, minus one-time) | 502 |
| Cumulative bind groups created (30 frames) | ~15,000 (500/frame × 30) | 500 |
| Cache hits (30 frames) | n/a (no pool) | 14,558 |
| Cache size at steady state | n/a | 1,002 entries |
| Frame time median | 5.00 ms | 1.00 ms |
| Frame time p95 | 23.30 ms | 1.40 ms |
| WebGL2 steady allocations / frame | 0 (immediate uploads) | 0 (unchanged; scene-level PBR/CSM packed once per frame) |

Measurement method, before: `packages/engine/src/submission.ts` at
fb99dd7^ had no `poolStats()`; a measurement-only patch wrapped
`device.createBuffer` / `createBindGroup` / `createSampler` with
per-draw counters (reset at `draw()` entry) and exposed them via
`frameAllocations()`. Frame ms recorded around `renderer.render()`
in a `pool-demo-baseline.html` variant. The patch lived only in a
disposable git worktree — it is not in main.

Measurement method, after: `scripts/pool-check.mjs --api all` on
main (PASS both lanes; WebGPU `steadyAlloc=1 hits=14558 size=1002`,
WebGL2 `steadyAlloc=0`), plus `pool-demo.html` recording
`performance.now()` around each of the 30 `render()` calls
(`frameMs` in `window.__pool`).

Draw counts identical on both heads: `drawCalls=500`,
`triangles=6000`.

## Invalidation

- **Content changes (material / light / model):** pools are keyed
  by packed content (FNV-1a `hashFloats`), not mesh identity
  (`packages/engine/src/uniform-pool.ts:12-15`). A changed float
  hashes differently, so the new entry is created and drawn with
  the new contents the same frame — no one-frame lag, no stale
  uniforms (`submission.ts:1753-1766`: `main:${mainHash}` lookup,
  miss → allocate + `writeBuffer` + store).
- **Resize:** viewProj is packed at offsets 0-15 of every mesh's
  uniform block (`submission-uniforms.ts:131`), so a resize
  changes every hash and re-creates entries once; no pool reset
  is needed. No resize-specific pool code exists.
- **Shadow / GI / IBL changes:** the bind-group key includes
  `csmHash`, `pbrHash` and `scene.gi?.version`
  (`submission.ts:1753`); CSM/PBR buffers pool under their own
  hashes (`submission.ts:2509-2538` pattern). GI textures
  re-upload when `gi.version` changes
  (`submission.ts:1600`, `1624`; version bumped on every relight,
  `submission.ts:140-141`).
- **Device loss / recreation:** pools are instance fields on the
  renderer (`submission.ts:1285-1287`); a new device comes from a
  new renderer via `create()`, so pools are dropped with the
  device (`uniform-pool.ts:22-23`).
- **Lane switch:** lanes are separate renderer instances; WebGL2
  has no buffers/bind groups by construction, `poolStats()`
  reports zeros (`submission.ts:1225`).
- **Cap:** `UniformPool` clears and rebuilds past `cap` (4096),
  then steady state returns (`uniform-pool.ts:85-88`); unit
  tests cover hash identity, single-float distinction, hit/miss
  accounting, cap rebuild, and `clear()` — 5/5 pass
  (`uniform-pool.test.ts`).

## Deferred / gaps

- Frame ms are CPU-side `render()` time in headless SwiftShader
  (GPU queue submission is async); treat as relative, not
  device frame budgets.
- WebGL2 has no allocation counter by construction (immediate
  uploads); the before/after allocation table is WebGPU-only.
- Per-material bind-group pooling waits on #260 texture
  submission (PR #279); `poolStats.frameAllocations` counts the
  single shared shadow sampler per WebGPU frame.
