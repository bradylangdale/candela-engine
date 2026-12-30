# Decisions (ADRs)

> **Rename note (2026-12-29, #266):** the engine was renamed
> Lumen → Candela at Brady's direction. ADR text below is historical
> and is not rewritten; current names are Candela / `@candela/*` /
> Python `candela` (with a one-release deprecated `lumen` alias).
> References to Unreal Engine's "Lumen" GI system, where they
> occur, are about Unreal's system and keep that name.

Decisions are recorded as small ADRs so a future reader (or agent)
can see *why*, not just *what*. Status: **Proposed** = default
chosen, awaiting Brady's sign-off; **Accepted** = locked.

## ADR-001 — Renderer: WebGPU primary, WebGL2 fallback
- **Status:** Accepted
- WebGPU is the future (compute, bind groups, HDR); WebGL2 still
  covers most phones and Safari. One abstract device layer, two
  backends. Shader: WGSL primary, GLSL ES 3.0 twin.
- Alternative rejected: WebGL2-only (no compute → no Tier 2 GI).

## ADR-002 — Language: TypeScript core, WASM for heavy math
- **Status:** Accepted
- TS for engine + shells (one toolchain, web-native). Physics and
  any hot loops in WASM (Rapier). No C++/Rust engine core — shipping
  one build for three platforms wins over a second native renderer.

## ADR-003 — GI: tiered probes/bake, not real-time path tracing
- **Status:** Accepted
- Tier 0 baked lightmaps + probes; Tier 1 SSAO + dynamic probes;
  Tier 2 compute reflections/GI accumulation. Full path tracing is
  a v2 stretch. "Realistic" = PBR + IBL + indirect diffuse, not
  per-pixel rays everywhere.
- Alternative rejected: bake-only (flat on dynamic scenes) and
  full ray-trace (mobile never reaches it).
- Amendment (2026-12-29, Brady: "I want lumen to support
  real-time GI with dynamic lights"): Tier 1 dynamic probes are
  implemented CPU-side as DDGI-style cached-hit relighting in
  `packages/engine/src/gi.ts` (`createGIProbeGrid`): capture
  raycasts box geometry once per probe x sample, then each frame
  relights cached hits under dynamic point lights (shadow-ray
  direct + previous-grid indirect feedback, SH2, hysteresis,
  optional probe amortization). Same grid/texture path on WebGL2
  and WebGPU (no lane fork); dynamic objects receive GI and
  contribute after `refreshCapture`. Tier 2 compute GI unchanged
  as the post-v1 path.

## ADR-004 — Python: Pyodide (real CPython in WASM)
- **Status:** Accepted
- Real CPython, numpy, real stdlib — scripts feel like Python, not
  a dialect. Cost: bundle + startup; mitigated by worker + lazy load.
- Fallback: MicroPython WASM behind the same bridge interface.
- Alternative rejected: Skulpt (JS-transpiled, slow, no numpy) and
  JS-only scripting (misses the point).

## ADR-005 — Physics: Rapier (Rust → WASM)
- **Status:** Accepted
- Deterministic, CCD, good TS bindings, runs identical on all
  platforms. Fixed-step accumulator in engine, interpolation on render.
- Alternative rejected: cannon-es (pure JS, weaker CCD) and custom
  engine (a whole second project).

## ADR-006 — Shells: PWA + Tauri + Capacitor
- **Status:** Accepted
- One web build wrapped three ways. Tauri over Electron for
  footprint; Capacitor for iOS/Android without a second native
  renderer.
- Alternative rejected: Electron-only (no mobile) and native C++
  (two renderers, two everything).

## ADR-008 — M2 Lighting defaults: IBL from #42, probe/CSM budgets, bake offline
- **Status:** Proposed (defaults carried from decision issue #141; Brady overrides in-thread)
- IBL reuses the #42 prefiltered cubemap mip chain (equirect → prefiltered,
  cached) as the irradiance/PMREM source — no re-precompute, no new HDRI
  source (locked #47: polyhaven/hdri-skies 1k–2k).
- Probes: Tier 0/1 only (per SCOPE/ADR-003). **Budget default: ≤1024
  probes per scene, manual placement, baked offline** — no runtime GI
  solve. Second-order SH, half-float ≈54 bytes/probe (1024 ≈55 KiB),
  well under the 8192-probe interactive-bake guardrail in prior art.
- Shadows: **CSM cascade count default: 4** (the standard default/max in
  Babylon.js and Spline, 2–4 range), practical split, PCF, reusing the
  M1 shadow pass; directional lights only.
- SSAO: Tier 1 only (WebGPU lane); WebGL2/mobile stays Tier 0.
- Bake: offline light-bake tool producing static irradiance/shadow data
  consumed by the demo; no editor (stretch).
- Perf budget cited (docs/SCOPE.md): desktop ≥60 fps @1080p, mobile
  ≥30 fps @720p, <100 draw calls. Build issues #142–#146 are
  dependency-ordered on these defaults; #142 is the only Ready head.

## ADR-007 — Project management: GitHub only (for now)
- **Status:** Accepted
- Issues + Projects (board) + Milestones + labels + PR templates
  + Actions CI. `docs/` holds the narrative (scope/ADRs/roadmap);
  GitHub holds the tasks. No external PM tool until the team > 1.

## ADR-009 — Phase 4: virtualized geometry + radiance-cache GI (Nanite/Lumen-like)
- **Status:** Proposed (Brady direction 2026-12-29: "our own unreal
  engine 5 nanite+lumen like system"; architecture + roadmap only,
  no implementation authorized by this ADR alone)
- Full design: [PHASE4-VIRTUALIZED-GEOMETRY-GI.md](PHASE4-VIRTUALIZED-GEOMETRY-GI.md).
  Geometry: offline cluster DAG (~128-tri meshlets, screen-space
  error cut, paged streaming); GPU culling + HZB + indirect draws
  on Tier 2, CPU selection on Tier 1/0; hardware raster first,
  software rasterizer is an evaluation slice with kill criteria.
  GI: existing DDGI-style probe grid gains depth/visibility
  (Chebyshev, kills light leak), then Tier 2 compute re-trace
  against mesh distance fields into an octahedral radiance cache
  (dynamic emissive + sky), screen-space cache, probe/SSR glossy;
  WebGL2 ceiling stays CPU cached-hit relighting. Sponza is the
  proving ground; targets (60 fps 1080p Tier 2, ≤750k drawn of
  ~3.75M source triangles, GI ≤1.5 ms) are targets to measure
  against, not results. Amends ADR-008's ≤1024-probe budget for
  Tier 2 only (≤8192 in cascades). ADR-003 stands: no full path
  tracing, no hardware-RT assumption.
- Alternatives rejected: conventional LOD/instancing as the
  destination, baked-only GI, screen-space-only GI, waiting for
  WebGPU ray tracing/mesh shaders (see companion doc §10).
