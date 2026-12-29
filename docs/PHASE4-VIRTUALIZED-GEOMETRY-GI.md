# Phase 4 — Virtualized geometry + dynamic GI (Nanite/Lumen-like)

Status: **Proposed** (ADR-009 in [DECISIONS.md](DECISIONS.md)).
Direction: Brady, 2026-12-29 — "I'd love to see us have our own
unreal engine 5 nanite+lumen like system for this engine".
Author: Muse. This document is architecture + roadmap only; it
authorizes no implementation slice by itself. Each slice below gets
its own issue/PR through the loop (reviewer → PM → worker).

Names: "Nanite-like" and "Lumen-like" describe the *shape* of the
systems (cluster-DAG virtualized geometry; radiance-cache GI with
distance-field traces). They are not Unreal compatibility, not Epic
code, and not a claim of feature parity. Working names in code
should be ours (e.g. `virtualGeometry`, `radianceCache`) so nobody
has to guess what is actually implemented.

Proving ground: **Sponza** (Phase 3). Every target below is stated
against the Sponza atrium because it is the scene Brady will
actually look at; a system that only works on boxes has not met
this ADR. Asset note from Phase 3 research: the Khronos Sponza
(~262k triangles, 103 primitives) is license-encumbered for
redistribution; the Intel New Sponza (CC-BY, ~3.75M triangles) is
the derivative target for the high-count claims. The 262k scene
proves correctness; only the ~3.75M scene can prove virtualization.

## 1. Where we actually are (main @ 9a7459d, 2026-12-29)

Verified by reading the code, not the roadmap:

- **GI**: `packages/engine/src/gi.ts` — DDGI-style cached-hit
  relighting (#241/#242, merged). Capture raycasts *box* geometry
  once per probe × Fibonacci sample (default 256), caches hit
  point/normal/albedo/emissive/distance; per frame it relights
  cached hits under dynamic point lights (shadow-ray direct +
  previous-grid indirect feedback), projects to SH2, blends with
  hysteresis (default 0.85), amortizable via `probesPerFrame`.
  CPU on both lanes; the grid reaches the GPU as a 9×probeCount
  float data texture (`SubmissionGI`, re-uploaded on `version`
  bump). Stated limits in the file header are the Phase 4 work
  list: box-only capture, static between `refreshCapture`, point
  lights only, **no probe visibility term (light leaks through
  thin occluders)**, SH2 angular blur, CPU relight.
- **Submission**: `submission.ts` (~2,660 lines) is the dual-lane
  renderer. Geometry is interleaved pos/normal/colour (9
  floats/vertex), **no UVs, no textures in submission**; materials
  are factors (metalness/roughness) + vertex colour. Shading modes
  are mutually exclusive (`lit|unlit|sh2|ibl|combined|pbr|gi`) —
  there is **no unified GI + shadow + tonemap mode**: `gi` has no
  shadow map (point-light shadows are #250, in flight), `combined`
  has CSM but no probes, `pbr` has clustered lights but CSM-key
  shadows only. Draws are per-mesh `drawIndexed`; no indirect
  draws, no multi-draw, no GPU culling.
- **Plan layer**: `renderer.ts` `planFrame()` frustum-culls
  renderables by world AABB (CPU, per renderable). This is the
  seam GPU cluster culling grows from — and the fallback that
  must keep working.
- **glTF**: `gltf.ts` imports the **first mesh / first primitive
  only**, factor materials, no texture maps. Sponza (103+
  primitives, textured) cannot load through it today; Phase 3
  owns fixing that, Phase 4 consumes it.
- **Clusters**: `clusters.ts` is *light* clustering (froxel
  assignment, compute on WebGPU / CPU texture on WebGL2) — not
  geometry clusters. It is, however, proof the codebase already
  has one compute-with-CPU-fallback pattern to copy.
- **Tiers** (docs/SCOPE.md, ADR-003/008): **Tier 0 = WebGL2**
  (baked/static probes), **Tier 1 = WebGPU** (SSAO, dynamic
  probes, clustered lights), **Tier 2 = WebGPU compute**
  (desktop discrete GPU; reflections/GI accumulation). Note
  WebGPU always has compute shaders; Tier 1 vs Tier 2 is a
  *budget/capability class* (device limits, measured frame cost,
  user override), not an API feature bit. `device.ts`
  `Capabilities` currently reports backend/compute/hdr/msaa/
  maxLights only — Phase 4 needs limits + a tier decision in
  there, made once, not per demo.

Phases 1–3 are in flight and Phase 4 does not preempt them:
Phase 1 testing audit (#244, slices landing), Phase 2 engine
cleanup/refactor, Phase 3 Sponza dynamic GI + physics, plus the
point-light shadow slice (#250). This ADR's job is to make sure
those phases don't paint Phase 4 into a corner (§7) and to order
the work so each slice is shippable alone (§8).

## 2. Decision summary

1. **Geometry**: offline-built cluster DAG (meshlets ≈128
   triangles, simplified parents, screen-space error metric),
   streamed in pages, culled per cluster. GPU-driven on Tier 2
   (compute culling + HZB occlusion + indirect draws), CPU
   selection on Tier 1/Tier 0. Hardware rasterizer first;
   software rasterizer is an *evaluation slice with kill
   criteria*, not a commitment.
2. **GI**: evolve the existing probe grid into a radiance cache:
   add probe depth/visibility (kill the leak), then
   distance-field traces so probes re-trace real geometry
   (including dynamic/emissive/sky) instead of relighting cached
   box hits, plus a screen-space radiance cache for near-field
   detail and glossy reflections (probe + SSR fallback). WebGL2
   keeps today's CPU relighting as its ceiling — same grid, same
   sampling shader shape, lower update rate.
3. **One shading path**: a unified mode (direct + shadows + GI +
   IBL + tonemap) is a Phase 3 prerequisite and a Phase 4
   invariant. No new mutually-exclusive mode per feature.
4. **No demo-local twins** (standing rule): every piece lands in
   `packages/engine` (or a build tool in `scripts/`), demos
   consume it, `apps/web/engine.js` is regenerated, never
   hand-edited.

## 3. Lumen-like GI evolution

### 3.1 Step 1 — probe visibility (the leak fix)

Today a probe behind a thin wall still contributes its irradiance
to the other side, because trilinear SH2 interpolation has no
occlusion term. DDGI's answer, adopted here: each probe also
stores a **depth/visibility distribution** over direction —
mean distance and mean squared distance to captured hits
(Chebyshev visibility test at sample time). Sampling becomes:
for each of the 8 trilinear corners, weight by
`visibility(probe, direction to shading point)` in addition to
trilinear + normal weights; renormalize.

- Capture already records hit distance per sample (`gi.ts`), so
  the CPU path can build visibility from data it already has —
  this slice needs no new capture geometry. Store per probe an
  octahedral depth map, 8×8 texels × (mean, mean²) as RG16F
  (256 B/probe) alongside irradiance; on the CPU/SH2 path a
  reduced form (e.g. 6 axis depths + variance, or SH-projected
  moments) is acceptable if the leak test passes — decide in the
  slice PR with the test as evidence, not by taste.
- Acceptance is a picture + a number: a wall-with-doorway scene
  (and later Sponza side rooms) where the dark side stays dark
  with a bright dynamic light on the other side; leak ratio
  (irradiance on dark side ÷ bright side) reported before/after.

### 3.2 Step 2 — radiance cache with distance-field traces

Cached-hit relighting cannot see anything that moved, appeared,
or emits. The Tier 2 design replaces relight with **re-trace**:

- **Mesh distance fields**: per static mesh (later per cluster
  group), a signed distance field baked offline into an atlas —
  32³ R8/R16F per mesh is the starting point (32 KiB at R8;
  ~3.3 MiB for 103 Sponza primitives). Instances transform rays
  into mesh space; a coarse **global SDF clipmap** (e.g. 128³
  R16F = 4 MiB per cascade, 1–2 cascades around the camera)
  accelerates empty-space skipping and covers dynamic objects
  composited at low rate. Which of the two carries which query
  is a slice-level decision; the ADR fixes only that traces are
  SDF sphere-traces in compute — **no hardware ray tracing is
  assumed anywhere** (WebGPU has no RT API; see §9).
- **Probe update (compute)**: each frame, a budgeted subset of
  probes traces rays against the SDFs; hits sample the surface
  cache (albedo/emissive from the cluster/material data, direct
  lighting + previous-frame cache for bounce), and results
  accumulate into octahedral irradiance (8×8 RGBA16F = 512
  B/probe) + depth moments (§3.1) with hysteresis. Dynamic
  emissive surfaces and sky contribution enter naturally: a ray
  that misses samples the sky/env; a hit on an emissive surface
  returns its emission. That is the moment "move a glowing box
  and the room responds" becomes true — the human-verifiable
  headline of this step.
- **Budgets (targets, to be measured)**: update 256–512
  probes/frame at 128 rays/probe = 32k–65k SDF rays/frame;
  full-grid refresh of a 4,096-probe cascade in ~8–16 frames
  (visible lag on a light teleport is acceptable, flicker is
  not); GI update ≤1.5 ms of the frame on the Tier 2 reference
  GPU (§6). Probe count: Sponza-scale scenes need more than
  ADR-008's ≤1024 manual probes — Tier 2 raises the cap to
  ≤8,192 probes in cascades/clipmaps around the camera (memory
  at 768 B/probe ≈ 6 MiB), Tier 0/1 keep ≤1024. ADR-008's budget
  is amended by this ADR for Tier 2 only.
- **Data structures**: probe grid as storage textures/buffers
  (irradiance atlas + depth atlas, double-buffered or
  hysteresis in place), probe metadata buffer (origin/spacing/
  dims per cascade — same fields as today's `GIProbeGrid`, so
  the sampling contract survives), SDF atlas + instance table
  (transform, atlas offset, bounds). The CPU grid and GPU cache
  must present the *same sampling interface* to the shading
  shader (position+normal → irradiance, with visibility), so
  tiers differ in update path, not in shading code forks.

### 3.3 Step 3 — screen-space radiance cache + glossy reflections

Probes are too coarse for contact detail and glossy surfaces.

- **Screen-space cache**: a half-resolution radiance cache
  (e.g. one probe per 8×8 pixel tile at 960×540 ≈ 8k cache
  entries) traced/updated in compute, reprojected with depth/
  normal rejection, composited over the world probe term for
  near-field bounce. This is also where dynamic-object GI
  detail lives.
- **Glossy reflections**: probe-based specular (octahedral
  radiance is directional, unlike SH2 — another reason for the
  octahedral move) for rough/mid gloss; **SSR fallback** for
  sharp reflections where screen data exists, fading to probes
  at screen edges. No planar reflections, no RT reflections.
- Both are Tier 2. Tier 1 gets probe specular if the octahedral
  cache is present, else today's IBL; Tier 0 keeps IBL + SH2.

### 3.4 Fallbacks

- **Tier 1 (WebGPU, modest budget)**: CPU cached-hit relighting
  (today) + visibility, or compute probe update at reduced
  probes/frame if measured headroom allows — decided by the
  tier probe + frame-cost measurement, not by API name.
- **Tier 0 (WebGL2)**: today's CPU relighting is the ceiling:
  SH2 grid, visibility in reduced form, `probesPerFrame`
  amortization to hold frame rate, no SDF traces, no screen
  cache, no SSR. Same scene, same script, dimmer/coarser GI —
  transparent degradation per SCOPE.

## 4. Nanite-like virtualized geometry

### 4.1 Offline cluster builder

A build-time tool (`scripts/`, run on glTF in, cluster asset out;
not a runtime dependency):

- Partition each mesh into **meshlets of ~64–128 triangles**
  (128 is the starting target; the builder reports the
  distribution, and the slice PR justifies the final number
  with drawn-cluster counts). Cluster = contiguous vertex/index
  range + bounds (sphere/AABB) + cone for backface culling +
  material id.
- Build a **DAG**: group neighbouring clusters, simplify the
  merged geometry (edge-collapse with error tracking), re-
  partition into parent clusters, repeat to a root. Each node
  records its **geometric error** (max deviation from the
  original surface) so runtime selection is a screen-space
  error test: draw the finest node whose projected error is
  under the tier threshold (≈1 px Tier 2, 2–3 px Tier 0/1),
  guaranteeing a watertight cut (parent/child error monotonic,
  shared boundary handling is the builder's problem — cracks
  are a builder bug, never a runtime patch).
- Output is a **paged asset**: cluster pages of 64–128 KiB
  (compressed: quantized positions, octahedral normals, delta/
  varint indices — exact codec is a slice decision with size
  evidence), a page table (bounds, error, material, residency),
  and the DAG metadata. The uncompressed geometry of the
  ~3.75M-triangle Sponza would be hundreds of MB; the asset
  budget is in §6 and the builder must report against it.
  Simplification quality is the long pole of this whole phase —
  budget for it honestly (§9).

### 4.2 Runtime selection + culling

- **Tier 2 (GPU-driven)**: compute pass walks the DAG cut
  (persistent threads / level-by-level expansion), applies
  frustum + cone + **HZB occlusion** culling (hierarchical
  depth from last frame, two-phase: draw previously-visible,
  test the rest, draw newly-visible), writes an **indirect
  draw buffer** grouped by material; rasterizer draws visible
  clusters with `drawIndexedIndirect`. CPU cost per frame is
  O(1)-ish in scene size; draw calls ≈ material count, not
  cluster count.
- **Tier 1 (WebGPU raster)**: CPU DAG-cut selection (same error
  metric) + frustum culling, then indirect or multi-draw where
  available; HZB optional if measured cheap. This is also the
  correctness reference the GPU path is diffed against.
- **Tier 0 (WebGL2)**: CPU selection only, coarser error
  threshold, clusters merged into per-material batches; WebGL2
  has no indirect draws in core, so draw calls are bounded by
  batching, and the triangle budget (§6) is set accordingly.
  Same asset, same cut logic — only the executor differs.
- **Streaming**: pages fetched on demand by DAG-cut need +
  prefetch by camera velocity; decode in a worker; upload
  budgeted per frame. Targets: ≤2 MiB/s sustained fetch after
  initial load on broadband, ≤4 pages decoded+uploaded per
  frame, resident geometry+texture caps per tier (§6). A page
  that isn't resident renders its parent — pop-in is a quality
  bug to measure, never a hole in the world.

### 4.3 Software rasterizer — honest feasibility

UE5 Nanite's software rasterizer exists because hardware
rasterizers waste work on micropolygons. In WebGPU compute we
would write a visibility-buffer rasterizer: bin triangles to
tiles, rasterize in compute, resolve depth+cluster-id with
atomics, shade from the visibility buffer.

Feasibility, stated plainly: **possible, probably not worth it
first.** WebGPU guarantees no subgroup operations (feature-gated
where present), no 64-bit atomics in core, storage-buffer
atomics are 32-bit (depth+id must pack into one `atomicMax`
word — doable), and there are no mesh shaders. A compute
rasterizer competes with very good fixed-function hardware on
exactly the GPUs Tier 2 targets; it wins only when triangles
are consistently sub-pixel, which our 1 px error threshold
mostly prevents by construction. It also forks the shading
path (visibility-buffer resolve vs forward) — the most
expensive kind of code for an agent team to keep correct.

Decision: **hardware raster + cluster culling is the plan.**
Software rasterization is slice (e), an evaluation with kill
criteria (§8): it proceeds past a spike only if profiling shows
rasterization of small triangles — not culling, not shading,
not bandwidth — is the frame bottleneck on the reference GPU,
and a prototype beats hardware raster on the same drawn set.
Otherwise it is recorded as evaluated-and-rejected in this ADR.

## 5. Tier matrix

| Capability | Tier 0 — WebGL2 | Tier 1 — WebGPU | Tier 2 — WebGPU compute (budget class) |
|---|---|---|---|
| Geometry | CPU cluster LOD, per-material batches, ~3 px error | CPU cut + indirect/multi-draw, ~2 px error | GPU DAG cut + HZB occlusion + indirect, ~1 px error |
| Streaming | Same pages, lower resident cap, coarser cut | Same pages | Same pages, prefetch |
| GI update | CPU cached-hit relight + reduced visibility, amortized | CPU relight + visibility (compute update if headroom measured) | Compute SDF re-trace, octahedral cache + depth moments |
| GI sampling | SH2 trilinear + visibility weights | Same shader contract | Octahedral + Chebyshev visibility |
| Screen cache / SSR | — | — (SSAO stays) | Half-res screen cache; SSR → probe fallback |
| Reflections | IBL | IBL (+ probe specular if cache present) | Probe specular + SSR |
| Shadows | CSM + point-light (#250), reduced map size | CSM + point-light | CSM + point-light, larger maps |
| Degradation rule | Same scene/script; coarser error, lower probe rate | Same; fewer probes/frame | Reference quality |

Invariants across tiers: one scene description, one asset, one
shading contract, quality chosen by the capability probe +
measured cost + user override — never by demo-local forks, and
never by removing scene content. A tier that cannot hold its
budget steps *down* (error threshold up, probes/frame down)
before it drops frames.

## 6. Measurable targets (targets, not measurements)

Nothing in this section has been measured yet. Each slice PR
reports measured numbers against these targets on named
hardware; a target missed with evidence is a finding, a target
quietly lowered is a waiver Brady must grant.

Reference classes: **Tier 2** = entry discrete GPU (RTX 3060 /
RX 6600 class) or Apple M-series, Chrome WebGPU, 1920×1080.
**Tier 1** = modern integrated GPU / flagship phone WebGPU,
1080p. **Tier 0** = mid-range Android WebGL2, 720p (SCOPE
budget). CI SwiftShader numbers are correctness evidence only,
never perf evidence.

| Metric (Sponza atrium, camera path fixed per slice) | Tier 2 target | Tier 1 target | Tier 0 target |
|---|---|---|---|
| Frame rate | 60 fps (16.7 ms) | 30 fps | 30 fps @720p |
| Source triangles (Intel Sponza) | ~3.75M | ~3.75M | ~3.75M (coarser cut) |
| Drawn triangles/frame | ≤750k | ≤400k | ≤200k |
| Drawn clusters/frame | ≤6,000 | ≤3,500 | ≤2,000 (batched) |
| Draw calls/frame (main pass) | ≤32 (≈materials) | ≤64 | ≤128 |
| Cluster culling cost | ≤0.5 ms GPU | ≤1 ms CPU | ≤2 ms CPU |
| GI update cost | ≤1.5 ms GPU, 256–512 probes × 128 rays | ≤2 ms CPU amortized | ≤2 ms CPU amortized |
| Shadow cost | ≤2 ms | ≤2 ms | ≤1.5 ms |
| Resident geometry+textures | ≤256 MiB | ≤128 MiB | ≤64 MiB |
| Probe cache memory | ≤8 MiB (≤8,192 probes) | ≤2 MiB (≤1,024) | ≤2 MiB |
| SDF memory | ≤16 MiB (mesh atlas + clipmap) | — | — |
| Streaming after load | ≤2 MiB/s, ≤4 pages/frame upload | same | same |
| Light-leak ratio (doorway test) | ≤0.1 dark÷bright | ≤0.15 | ≤0.2 |

Frame budget split at 60 fps (Tier 2, guide not guarantee):
culling 0.5 ms, depth/HZB 0.3 ms, shadows 2 ms, main shading
6–8 ms, GI update 1.5 ms, screen cache/SSR 1.5 ms, post/tonemap
0.5 ms, CPU submit ≤1 ms, slack for browser/compositor reality.
If the split proves wrong, the measured split replaces it in
this doc — with the numbers, not adjectives.

## 7. Boundaries Phases 2–3 must preserve

Phase 4 fails if the cleanup refactor or the Sponza work bakes
in assumptions these systems break. The following are review
criteria for Phase 2/3 PRs from this ADR onward:

1. **Submission takes data, not lane decisions.** Scene/geometry/
   material/GI descriptions stay backend-neutral value objects
   (as `SubmissionScene` is today); tier/lane selection happens
   in one place. No WGSL/GLSL types leaking into scene APIs.
2. **Geometry identity survives.** Meshes/primitives keep stable
   ids, bounds, and material references from loader to
   submission — cluster building, SDF baking, and page streaming
   all key off that identity. A loader that merges everything
   into one anonymous buffer destroys Phase 4's inputs.
3. **Textures are first-class in submission** (Phase 3): UVs,
   texture handles, and material maps in the material contract,
   not a Sponza-demo side channel. The surface cache (§3.2)
   samples the same material data.
4. **GI sampling is one contract**: position+normal →
   irradiance (+visibility), versioned updates, explicit
   origin/spacing/dims. CPU grid today, GPU cache tomorrow,
   same shader seam. Don't fork shading modes per GI flavour;
   converge on the unified mode (§2.3).
5. **The plan layer stays**: `renderer.ts` plan/counters
   (draw calls, triangles, culled counts) remain the measurable
   surface every slice reports through, extended with cluster/
   probe counters — not replaced by demo-local HUD math.
6. **Counters before claims**: any Phase 3 Sponza perf statement
   names hardware, resolution, lane, and drawn-vs-total counts.
   "Runs Sponza" without those is not evidence Phase 4 can use.

## 8. Roadmap slices (smallest vertical first)

Each slice: own issue, own PR(s), human-verifiable acceptance,
measured numbers vs §6, loop reviewer → PM → worker. Order is
dependency order; (c) may start before (b) finishes since they
touch different subsystems, but (a) gates everything geometric.

- **(0) Prerequisites (Phases 2–3, already in flight)**: unified
  shading mode (GI + shadows + tonemap), textured multi-
  primitive glTF loading, point-light shadows (#250), Sponza
  scene running on both lanes with counters. Phase 4 slices
  base on this, not beside it.
- **(a) Offline cluster builder + CPU LOD selection rendering
  Sponza.** Builder tool + paged asset format + CPU DAG cut in
  the engine, both lanes, per-material batches. Acceptance:
  Intel Sponza atrium renders recognizably correct (no cracks,
  no missing chunks) at a drawn-triangle count far below source
  (report both), camera move shows LOD transitions without
  holes; Khronos Sponza as the small correctness scene.
  *This slice alone is the Nanite proof-of-shape.*
- **(b) GPU cluster culling + HZB (Tier 2).** Compute DAG cut,
  frustum/cone/HZB culling, indirect draws; CPU path remains
  the reference and the Tier 0/1 path. Acceptance: same drawn
  set as CPU reference within stated tolerance, draw calls ≈
  materials, culling ms measured; occlusion actually removes
  clusters behind the atrium walls (counter evidence).
- **(c) Probe visibility.** Depth moments + Chebyshev-weighted
  sampling on the existing CPU grid first (both lanes).
  Acceptance: doorway leak test ratio before/after (§6),
  Cornell + Sponza side-room pictures, no regression in the
  dynamic-light relight demos.
- **(d) SDF traces + radiance cache (Tier 2).** Mesh SDF bake
  in the builder, compute probe re-trace, octahedral cache,
  dynamic emissive + sky, then screen-space cache and
  probe/SSR glossy. Acceptance: moving emissive object visibly
  lights Sponza/Cornell with no `refreshCapture`; sky change
  re-lights the atrium; GI ms + probes/frame measured; Tier 0/1
  unchanged behaviour.
- **(e) Software rasterizer evaluation.** Spike + measurement
  only, kill criteria in §4.3. Acceptance is a *decision with
  numbers* recorded in this ADR, whichever way it goes.
- **Streaming hardening** rides along with (a)/(b) (page fetch/
  decode/residency counters from the first slice; prefetch and
  eviction tuning after (b) when drawn sets are GPU-known).

Explicitly out of order: do not start (d) before (c) (traces
without visibility leak worse), do not start (b) before (a)
(GPU culling of an unproven asset format), do not let (e)
block anything.

## 9. Risks and non-goals

Risks, honestly:

- **Browser compute limits**: storage-buffer/texture limits,
  workgroup sizes, and driver variance (Dawn vs Safari vs
  Android) cap Tier 2 design space; no mesh shaders, no
  hardware RT, subgroup ops feature-gated. Mitigation: query
  limits in the capability probe, design to the guaranteed
  floor, measure on real devices (#225) — SwiftShader proves
  correctness only.
- **Asset pipeline cost**: cluster DAG simplification that
  doesn't crack, SDF baking, texture compression, and page
  codecs are each real projects; together they may exceed the
  runtime work. The builder is a product, with tests, or the
  runtime numbers are fiction.
- **Scope vs team**: this is an agent loop plus Brady's
  direction. UE5's systems are team-years; ours are scoped to
  one proving scene and three tiers, and slices must stay
  shippable-alone so a stall anywhere leaves a working engine.
- **Memory/bandwidth on mobile**: Tier 0 caps (§6) are the
  contract; if Sponza can't fit, Tier 0 renders a coarser cut
  of the same asset — it does not get a different scene.
- **GI temporal artifacts**: hysteresis lag, probe popping on
  cascade moves, screen-cache reprojection ghosts. Each needs
  a named test scene, not eyeballs alone.

Non-goals: Unreal/Nanite/Lumen compatibility or asset import;
hardware ray tracing; full path tracing (ADR-003 stands);
skinned/deforming virtualized geometry in the first cut
(rigid/dynamic objects use regular meshes + SDF proxies);
virtualized *textures* (texture streaming is ordinary mip/page
management if needed, not a second virtualization system);
editor tooling for cluster/SDF authoring beyond the builder CLI.

## 10. Alternatives considered

- **Just optimize conventional rendering** (instancing, merged
  batches, mesh LODs per object): gets Khronos Sponza running,
  does not scale to multi-million-triangle scenes or per-cluster
  occlusion; rejected as the *destination*, adopted as slice
  (a)'s fallback rendering path.
- **Baked GI only, bigger probes**: contradicts Brady's dynamic
  direction (ADR-003 amendment) and Phase 3's dynamic Sponza.
- **Screen-space-only GI (SSGI/SSR)**: cheap, leaks at screen
  edges, no off-screen bounce; adopted only as the near-field
  layer (§3.3), not the foundation.
- **Wait for WebGPU RT/mesh shaders**: no timeline we control;
  SDF traces + indirect draws are buildable on today's API.

— Muse, at Brady's direction (2026-12-29). Companion roadmap
issue links this ADR; slice issues are filed as each slice
starts, not all up front.
