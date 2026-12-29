# Lumen Engine

[![CI](https://github.com/bradylangdale/lumen-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/bradylangdale/lumen-engine/actions/workflows/ci.yml)
[![Docs](https://github.com/bradylangdale/lumen-engine/actions/workflows/deploy.yml/badge.svg)](https://github.com/bradylangdale/lumen-engine/actions/workflows/deploy.yml)
[![Demo check](https://github.com/bradylangdale/lumen-engine/actions/workflows/demo-check.yml/badge.svg)](https://github.com/bradylangdale/lumen-engine/actions/workflows/demo-check.yml)

A cross-platform 3D engine: **WebGPU primary / WebGL2 fallback**, PBR
rendering with tiered global illumination, rigid-body physics, and a real
**Python interpreter for runtime scripting** — one codebase for
**web, desktop, and mobile**.

Status: **M3 Physics complete** — M0 spikes (#2–#5), M1 Core
(#39–#46), M2 build (#142–#146, sign-off #154/PR #156), and M3
Physics (#166–#169, gate PR #174) are closed; the repo-wide refactor
(#158, PRs #160–#164) deduped the M2 demos onto a shared helper
module. **M4 Python scripting is in progress** — bridge core #176
(PR #181) landed; typed API #177, hot reload #178, and the demo
gate #179 are next.
Engine packages (`packages/engine`, `packages/physics`,
`packages/python-bridge`), the M1 smoke demo (`apps/web/demo.html`),
the combined M2 demo (`apps/web/m2-demo.html`), and the M3 physics
demo (`apps/web/physics-demo.html`) all run with CI,
visual gate, and docs site green on `main`. Docs site live at
<https://bradylangdale.github.io/lumen-engine/> — demo pages are
embedded there under `demos/`, API reference under `reference/`.
Decisions in [`docs/DECISIONS.md`](docs/DECISIONS.md), plan in
[`docs/ROADMAP.md`](docs/ROADMAP.md), full scope in
[`docs/SCOPE.md`](docs/SCOPE.md), coding standards in
[`docs/CODING-STANDARDS.md`](docs/CODING-STANDARDS.md).

## Demos

Every demo below runs live from the docs site — the same pages used for
product verification. M1/M2 demos publish `window.__lumen*` counters
and a final `DEMO_JSON`/`PERF_JSON` line; M0 spikes publish their
`*_JSON` contract the same way.

| Demo | What it proves | Issue |
|---|---|---|
| [M4 Python bridge demo](https://bradylangdale.github.io/lumen-engine/demos/m4/index.html) | Pyodide worker + `lumen` module: Python spawns, moves, and rotates a box | #176 |
| [M3 physics demo](https://bradylangdale.github.io/lumen-engine/demos/m3/index.html) | Rapier debug draw + physics-driven camera on both lanes — the M3 gate | #169 |
| [M2 combined demo](https://bradylangdale.github.io/lumen-engine/demos/m2/index.html) | IBL + light probes + CSM + SSAO + offline bake on both lanes — the M2 sign-off page | #154 |
| [M1 smoke demo](https://bradylangdale.github.io/lumen-engine/demos/smoke/index.html) | PBR box + glTF quad, orbit camera, forward+, HDR env | #46 |
| [M2 IBL](https://bradylangdale.github.io/lumen-engine/demos/m2/ibl.html) | Image-based lighting, prefiltered mip chain | #142 |
| [M2 light probes](https://bradylangdale.github.io/lumen-engine/demos/m2/probes.html) | SH2 light probes (manual + baked) | #143 |
| [M2 SSAO](https://bradylangdale.github.io/lumen-engine/demos/m2/ssao.html) | Tier 1 screen-space ambient occlusion (WebGPU) | #145 |
| [Tumbling Box Playground](https://bradylangdale.github.io/lumen-engine/demos/tumbling-box/index.html) | Box drops tilted with spin on real Rapier physics, joint modes, sliders, live readouts | #229 |
| [M2 light bake](https://bradylangdale.github.io/lumen-engine/demos/m2/bake.html) | Offline bake consumed at runtime | #146 |
| [M0 capabilities](https://bradylangdale.github.io/lumen-engine/demos/m0/capabilities.html) | WebGPU/WebGL2, compute, HDR and MSAA detection | #2 |
| [M0 triangle](https://bradylangdale.github.io/lumen-engine/demos/m0/triangle.html) | Same triangle via raw WebGPU and raw WebGL2 | #3 |
| [M0 Pyodide](https://bradylangdale.github.io/lumen-engine/demos/m0/pyodide.html) | Real CPython in a Web Worker — the Python scripting proof | #4 |
| [M0 frame-time harness](https://bradylangdale.github.io/lumen-engine/demos/m0/perf.html) | fps, p50/p95/max frame time and JS heap | #5 |

## Quick start

```sh
# Install workspace dependencies (Node >= 22.23.4; pnpm 10)
pnpm install

# Docs site (Astro Starlight 0.43 + TypeDoc) — includes the demo pages under demos/
pnpm docs:dev          # local dev server
pnpm docs              # production build

# Validate the docs build + demo embedding without a server
python3 scripts/build-docs.py --check
```

## Layout

| Path | What |
|---|---|
| `packages/engine` | Renderer, scene graph, math, materials, input |
| `packages/python-bridge` | Pyodide host + typed `lumen` Python API |
| `packages/physics` | Rapier (WASM) wrapper, bodies, joints, queries |
| `apps/web` | Browser demos / playground |
| `apps/docs` | Astro Starlight docs site + API reference |
| `apps/desktop` | Tauri shell (same web build, native window) |
| `apps/mobile` | Capacitor shell (iOS/Android, same web build) |
| `examples/` | Scripted scenes, one per feature |
| `spikes/` | Throwaway proofs (M0 capability detection) |
| `docs/` | Scope, architecture, ADRs, roadmap, PM notes |

## Guiding rules

1. One render loop, three shells. Platform code never reaches the engine.
2. Python is a guest, not the hot loop: scripts run on events/ticks and
   call typed engine bindings; per-frame math stays in TS/WASM.
3. Every feature ships in three tiers: WebGL2-safe, WebGPU, WebGPU+
   compute. Mobile is the perf budget, desktop is the quality ceiling.
4. Scope is cut in milestones; a milestone is not done until it is
   demonstrable on a phone, a desktop browser, and a real device.
