<!-- candela:hero:start -->
<p align="center"><img src="apps/docs/public/logo.svg" width="112" height="112" alt="Candela candle logo"></p>

# CANDELA

**One candle. Every bounce.**
<!-- candela:hero:end -->

Candela is a cross-platform 3D engine with **WebGPU primary and
WebGL2 fallback**, PBR rendering with real-time global illumination,
rigid-body physics, and a **real Python interpreter for runtime
scripting** — one codebase for **web, desktop, and mobile**. The
current release line is **v0.1**, and every feature named on this
page is shipped and exercised by a live demo below.

The scene at the top of the docs homepage is not a screenshot: the
engine captures the room into SH2 light probes, then relights those
probes every frame as the candle orbits, so colour bleeding tracks
the light, and the blocks cast real point-light shadows. Drag to
orbit the camera; toggle GI or shadows off and the bounce/shadow
is gone — that comparison is the point.

## Python first

Python is a first-class scripting surface, not a console bolted on
afterwards. Scripts run in a real CPython interpreter (Pyodide in a
Web Worker) against typed engine bindings: spawn physics bodies,
drive the key light, register per-tick animation handlers. On the
docs homepage this exact script is live and editable — change the
drop, the spin, or the light colour, hit Run, and the scene
responds. An Add box button drops more rigid bodies into the
running scene, and the camera drag-orbits like every demo here.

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

# One warm candle, orbiting. Edit the colour and hit Run.
candela.light.set_color((1.0, 0.62, 0.32))
candela.light.set_intensity(2.6)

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

The TypeScript surface drives the same renderer and the same Rapier
physics world. Demos are plain static pages: import the engine
artifact, create a renderer, step physics, render the poses. The
docs homepage runs this scene live next to the code.

<!-- candela:typescript:start -->
```ts
import { createEngineRenderer, cubeGeometry, groundGeometry,
  lookAt, modelMatrixQuat, multiply, perspective } from "./engine.js";
import { PhysicsWorld } from "./physics.js";

const renderer = await createEngineRenderer(canvas, { api: "webgl2" });
const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });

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
    clearColor: [0, 0, 0, 1], shading: "lit", ambient: 0.16,
    light: { position: [3, 2.4, 0], color: [1, 0.66, 0.42],
             intensity: 2.6, shadow: true },
  });
}
```
<!-- candela:typescript:end -->

## Light in a hall

<!-- candela:atrium:start -->
Global illumination earns its keep in enclosed spaces: columns,
lintels, and side walls that only ever see bounced light. The
atrium on the docs homepage is built from engine boxes captured
into the same SH2 probe grid as the hero scene, lit by a single
warm source. Flip GI off and the hall collapses to direct light
only; flip it back on and every bounce returns. A stylized
on/off toggle switches between the pastel poster grade and
natural stone, and the columns cast real shadows either way.
<!-- candela:atrium:end -->

## Features

- **Dual-lane renderer** — WebGPU primary, WebGL2 fallback, one
  submission layer; demos never hand-roll lane code.
- **Real-time global illumination** — raycast-captured SH2 probe
  grids relit every frame under moving lights, with multi-bounce
  feedback, point-light cube shadow maps, and GI/shadows on/off
  comparisons in the Cornell demo.
- **PBR and image-based lighting** — GGX materials, prefiltered
  environment mip chains, SH2 light probes, cascaded shadow maps,
  SSAO, and offline light bakes consumed at runtime.
- **Rigid-body physics** — Rapier (WASM) behind a fixed-step
  accumulator: bodies with full orientation, joints (revolute,
  spring, rope, and more), motors, forces, scene queries, and
  collision events, identical from TypeScript and Python.
- **Python scripting** — real CPython via Pyodide in a worker,
  typed `candela` module (`scene`, `physics`, `light`, `input`,
  `animate`), editable scripts with Run/Re-run and hot reload.
- **glTF loading** — meshes with PBR material factors straight into
  the engine geometry format.
- **Three shells, one build** — web, desktop (Tauri), and mobile
  (Capacitor) run the same web build; the docs site is installable
  as a PWA.
- **Verified demos** — every demo page publishes a machine-readable
  contract and runs in CI headless gates on both lanes.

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
```

## Demos

Every demo runs live from the docs site — the same pages used for
product verification, publishing `window.__candela*` counters and a
final JSON contract line. Links here are relative to this repo; the
docs homepage rewrites them to the built demo pages.

| Demo | What it proves |
|---|---|
| [Cornell Box GI](apps/web/cornell-box-demo.html) | Real-time GI colour bleeding relit every frame under an orbiting light; GI on/off toggle |
| [Tumbling Box Playground](apps/web/tumbling-box-demo.html) | Tilted box tumbles and settles on the real engine + Rapier; sliders and joint modes |
| [Dynamic lighting + Python](apps/web/m5-demo.html) | Editable Python with Run/Re-run: drop physics boxes, orbit the light from Python |
| [Python bridge](apps/web/python-bridge.html) | Pyodide worker + `candela` module: Python spawns, moves, and rotates a box |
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
