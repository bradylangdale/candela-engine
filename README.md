<!-- candela:hero:start -->
<p align="center"><img src="apps/docs/public/logo.svg" width="112" height="112" alt="Candela point-source logo"></p>

# CANDELA

**One candle. Every bounce.**
<!-- candela:hero:end -->

A cross-platform 3D engine: **WebGPU/WebGL2**, real-time global
illumination, Rapier physics, and **real Python scripting** — web,
desktop, and mobile from one codebase. **v0.1**, all live below.

Not a screenshot. Probes relight every frame as the light orbits;
colour bleeding and shadows track the light. Drag to orbit, toggle
GI/shadows off, compare.

## Python first

Real CPython (Pyodide), typed engine bindings. This script is
**live and editable** on the homepage — change it, hit **Run**.

<!-- candela:python:start -->
```python
import math

# Fixed floor: its top surface is the ground plane (y = -0.5),
# so a 1-unit box comes to rest with its centre near y = 0.
candela.physics.add_body("box", [8, 0.2, 8],
                         position=(0, -0.6, 0), fixed=True)

# A real rigid body with orientation: dropped tilted, with spin.
box = candela.physics.add_body(
    "box", [1, 1, 1], position=(0.0, 2.5, 0.0),
    euler_deg=(25.0, 0.0, 15.0), angvel=(1.2, 2.0, 0.6),
)
candela.physics.add_body("sphere", [0.45], position=(1.6, 3.5, 0.0),
                         restitution=0.7)

# One point source, orbiting. Edit the colour and hit Run.
candela.light.set_color((1.0, 0.70, 0.72))
candela.light.set_intensity(4.2)

_state = {"t": 0.0}


def _orbit_light(dt):
    _state["t"] += dt
    t = _state["t"]
    candela.light.set_position(
        (3.0 * math.cos(t * 0.9), 2.2 + 0.5 * math.sin(t * 1.7),
         3.0 * math.sin(t * 0.9))
    )


candela.animate(_orbit_light)
print("dropped", box.id, "from", box.position, "- edit me, hit Run")
```
<!-- candela:python:end -->

## TypeScript, same engine

Same renderer, same physics. Live next to the code.

<!-- candela:typescript:start -->
```ts
import { createEngineRenderer, cubeGeometry, groundGeometry,
  lookAt, modelMatrixQuat, multiply, perspective } from "./engine.js";
import { PhysicsWorld } from "./physics.js";

const renderer = await createEngineRenderer(canvas, { api: "webgl2" });
const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });

// Real-time GI over the whitish floor; box colour is a random pick
// from the red-to-blue gradient, refreshed into the probe capture.
const gi = createGIProbeGrid({ boxes: [floorBox], light, /* … */ });

world.addBody("box", [10, 0.2, 10],
  { position: [0, -0.6, 0], fixed: true });
const box = world.addBody("box", [1, 1, 1], {
  position: [0, 2.5, 0],
  eulerDeg: [25, 0, 15],
  angvel: [1.2, 2.0, 0.6],
  restitution: 0.25,
});

function frame(dt: number) {
  world.advance(dt);
  const pose = world.getInterpolatedTransform(box);
  renderer.render({
    meshes: [
      { geometry: groundGeometry() },
      { geometry: cubeGeometry(0.5),
        model: modelMatrixQuat(pose.position, pose.rotation, 1) },
    ],
    viewProj, cameraPosition: eye,
    clearColor: [0, 0, 0, 1], shading: "gi", ambient: 0.07, gi: giSubmission,
    light: { position: [3, 2.4, 0], color: [1, 0.70, 0.72],
             intensity: 4.2, shadow: true },
  });
}
```
<!-- candela:typescript:end -->

## Light in a hall

<!-- candela:atrium:start -->
One point source, every bounce. Toggle GI, shadows, and the
stylized grade — watch the hall change.
<!-- candela:atrium:end -->

## Features

- **Dual-lane renderer** — WebGPU primary, WebGL2 fallback.
- **Real-time GI** — SH2 probe grids relit every frame, multi-bounce,
  point-light shadows.
- **PBR + IBL** — GGX, prefiltered environments, CSM, SSAO, bakes.
- **Physics** — Rapier: orientation, joints, motors, queries, events.
- **Python** — real CPython via Pyodide, typed `candela` module.
- **glTF** — PBR meshes straight into the engine.
- **Three shells** — web, Tauri desktop, Capacitor mobile, one build.
- **Verified demos** — CI headless gates on both lanes.

## Quick start

```sh
# Install workspace dependencies (Node >= 22.23.4; pnpm 10)
pnpm install

# Docs site (Astro Starlight + TypeDoc), demos embedded under demos/
pnpm docs:dev          # local dev server
pnpm run docs          # production build

# Validate the docs build + demo embedding without a server
python3 scripts/build-docs.py --check

# Engine gate: every demo must demo the engine
node scripts/demo-engine-gate.mjs

# Run the PR CI checks locally (mirrors .github/workflows)
pnpm ci:local:fast   # check + docs jobs only, no browser
pnpm ci:local        # full PR suite: browser/visual/perf gates too
node scripts/ci-local.mjs --list        # groups and their workflows
node scripts/ci-local.mjs --only=orbit,visual-gate
```

`ci:local` needs Node >= 20 (CI uses 22), pnpm 10, and python3;
the full run also needs Chrome/Chromium (`CHROME_PATH` overrides)
and, on Linux, a Vulkan ICD (`libvulkan1` + `mesa-vulkan-drivers`)
for the WebGPU lane. Docker/Tauri/Capacitor legs are behind
`--all`; nightlies and deploy are not PR checks and are excluded.

## Demos

All live from the docs site. Same pages CI verifies.

| Demo | What it proves |
|---|---|
| [Sponza: dynamic GI + physics](apps/web/sponza-demo.html) | Intel Sponza CC-BY derivative: dynamic GI from the shared proxy set + physics crates/joints on the engine submission layer |
| [Merged shading proof](apps/web/merged-demo.html) | 8-cell toggle matrix (GI x shadow/key x albedo) on both lanes, asserted by `scripts/merged-check.mjs` |
| [Texture submission proof](apps/web/texture-demo.html) | Checker baseColor reads differently on opposite squares plus a spread of presented colours on both lanes, asserted by `scripts/texture-check.mjs` |
| [Cornell Box GI](apps/web/cornell-box-demo.html) | Real-time GI colour bleeding relit every frame under an orbiting light; GI on/off toggle |
| [Tumbling Box Playground](apps/web/tumbling-box-demo.html) | Tilted box tumbles and settles on the real engine + Rapier; sliders and joint modes |
| [Dynamic lighting + Python](apps/web/m5-demo.html) | Editable Python with Run/Re-run: drop physics boxes, orbit the light from Python |
| [Python bridge](apps/web/python-bridge.html) | Pyodide worker + `candela` module: Python spawns, moves, and rotates a box |
| [M4 demo gate](apps/web/m4-demo.html) | Physics sandbox + light playground through the Pyodide worker, WebGL2 lane |
| [Physics](apps/web/physics-demo.html) | Rapier debug draw + physics-driven camera on both lanes |
| [Combined lighting](apps/web/m2-demo.html) | IBL + probes + CSM + SSAO + offline bake on both lanes |
| [Image-based lighting](apps/web/m2-ibl-demo.html) | Prefiltered environment mip chain |
| [Light probes](apps/web/m2-probes-demo.html) | SH2 light probes, manual and baked |
| [SSAO](apps/web/m2-ssao-demo.html) | Screen-space ambient occlusion |
| [Light bake](apps/web/m2-bake-demo.html) | Offline bake consumed at runtime |
| [Smoke demo](apps/web/demo.html) | PBR box + glTF mesh, orbit camera, HDR environment |
| [Capabilities probe](spikes/m0/index.html) | WebGPU/WebGL2, compute, HDR and MSAA detection |
| [Triangle probe](spikes/m0/triangle.html) | Same triangle via raw WebGPU and raw WebGL2 |
| [Pyodide probe](spikes/m0/pyodide.html) | Real CPython in a Web Worker |
| [Frame-time harness](spikes/m0/perf.html) | fps, frame-time percentiles, JS heap |

## Layout

| Path | What |
|---|---|
| `packages/engine` | Renderer, GI, scene graph, math, materials, input |
| `packages/physics` | Rapier (WASM) wrapper: bodies, joints, queries |
| `packages/python-bridge` | Pyodide host + typed `candela` Python API |
| `apps/web` | Browser demos / playground |
| `apps/docs` | Astro Starlight docs site + API reference |
| `apps/desktop` | Tauri shell (same web build, native window) |
| `apps/mobile` | Capacitor shell (iOS/Android, same web build) |
| `examples/` | Scripted scenes, one per feature |
| `docs/` | Scope, architecture, decisions, coding standards |

## Guiding rules

1. One render loop, three shells. Platform code never reaches the
   engine.
2. Python is a guest, not the hot loop: scripts run on events and
   ticks and call typed engine bindings; per-frame math stays in
   TypeScript/WASM.
3. Every feature ships in three tiers: WebGL2-safe, WebGPU, and
   WebGPU plus compute. Mobile is the perf budget, desktop is the
   quality ceiling.
4. A milestone is not done until it is demonstrable on a phone, a
   desktop browser, and a real device.

Decisions live in [docs/DECISIONS.md](docs/DECISIONS.md),
architecture in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and
coding standards in
[docs/CODING-STANDARDS.md](docs/CODING-STANDARDS.md).
