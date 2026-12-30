# Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Shells (thin):  PWA / Tauri (desktop) / Capacitor (mobile) │
│  apps/web ───────── apps/desktop ───── apps/mobile          │
└───────────────────────────┬─────────────────────────────────┘
                            │ same HTML/JS/WASM build
┌───────────────────────────┴─────────────────────────────────┐
│  Engine (TypeScript, packages/engine)                       │
│   SceneGraph · Renderer (WebGPU/WebGL2) · Materials/PBR     │
│   Lighting (IBL, probes, SSAO, CSM) · Input · Loop         │
│   Physics (packages/physics → Rapier WASM, fixed-step)     │
│   PythonBridge (packages/python-bridge → Pyodide worker)   │
└─────────────────────────────────────────────────────────────┘
```

## Renderer

- **Abstract device layer**: `RenderDevice` interface with two impls —
  `WebGPUDevice` (preferred) and `WebGL2Device` (fallback). Shaders
  written once in WGSL, transpiled/dual-authored for GLSL ES 3.0.
- Forward+ renderer with clustered lights (Tier 1+), single-pass
  depth pre-pass on mobile.
- PBR: metallic-roughness, HDR env maps (PMREM-style precompute on
  GPU, baked LOD mip chain), ACES tonemap, sRGB output.
- Shadows: cascaded shadow maps for directional/key lights
  (`combined`/`pbr` modes) and opt-in point-light cube shadow
  maps for `lit`/`gi` direct terms (#250), both PCF-softened and
  sharing the same six depth layers in the submission layer —
  the modes are disjoint, so no second shadow system. GI probe
  terms stay unshadowed (probes integrate occlusion).

## Lighting / GI (tiered — see SCOPE)

- Tier 0: baked lightmaps (offline bake via compute where available,
  else CPU bake at build time) + static light probes (SH/irradiance
  octogram per probe, GPU-computed from scene).
- Tier 1: dynamic probes updated at 4–10 Hz, SSAO, clustered
  directional + point lights, IBL diffuse irradiance. Dynamic
  probes landed as CPU cached-hit relighting (`createGIProbeGrid`
  in `packages/engine/src/gi.ts`, 2026-12-29): capture once,
  relight per frame under dynamic point lights, amortizable by
  probes/frame; identical grid consumed by both GPU lanes.
- Tier 2: compute GI: ray-traced reflections + progressive GI
  accumulation into a buffer, blended with Tier 1 probes.

No full path tracing in v1 — probes + bake is what survives mobile.

## Physics

- Rapier (`@dimforge/rapier3d`, WASM) world in `packages/physics`,
  fixed-step (60 Hz default) accumulator; render interpolates
  position + orientation (slerp) between steps.
- Full surface (#217): dynamic/fixed/kinematic bodies; box, sphere,
  capsule, cylinder, cone, rounded variants, convex hull, trimesh,
  heightfield, segment/triangle/polyline/halfspace shapes; quaternion
  + euler pose, linear/angular velocity, forces/torques/impulses
  (incl. at point), gravity scale, damping, CCD, sleep/wake,
  mass/density/inertia, friction/restitution, sensors, collision
  groups; impulse + multibody joints (fixed/revolute/prismatic/
  spherical/rope/spring/generic) with limits and motors; ray/shape
  casts and point projection; collision/contact-force/sensor events.
- `apps/web/physics.js` is generated from `packages/physics` by
  `scripts/build-physics-web.mjs` (sync-checked, like `engine.js`)
  importing the vendored Rapier build.

## Python bridge

- Pyodide in a dedicated Web Worker; engine exposes a `candela` module:
  `scene.spawn("box", ...)`, `obj.position`, `physics.add_body(...)`,
  `input.on(...)`, `animate` callbacks registered as tick handlers.
- Physics is the real engine (#217): Rapier is co-located in the
  worker (imports `physics.js` beside the page), injected into
  Pyodide as a synchronous backend, and the Python prelude delegates
  every `candela.physics` call to it. No Python-side sim twin; if the
  backend is missing, physics calls raise instead of faking it.
  Synchronous API preserved, no per-call host round-trips, same
  vendored assets on static hosting/PWA/Tauri/Capacitor.
- Scripts run on `load`, `tick`, `event` — never block the render
  thread; bridge uses postMessage + typed-array transfer for vectors.
- Dev: hot-reload `.py` files from `examples/`; production: scripts
  bundled with the scene.
- Fallback story if Pyodide is too heavy: MicroPython WASM build
  behind the same `PythonBridge` interface (ADR-004).

## Platforms

| Target | Shell | Notes |
|---|---|---|
| Web | PWA | Service worker, install prompt, offline cache of engine |
| Desktop | Tauri v2 | Native window, file dialogs, auto-update; same web build |
| Mobile | Capacitor 6 | iOS/Android WebView, touch/gyro, safe-area, haptics |

Desktop/mobile get *capability* differences, not different engines:
`Capabilities` probe (GPU tier, DPR cap, memory) drives quality.

## Monorepo

pnpm workspaces. `packages/*` are publishable libraries; `apps/*`
are thin entry points. CI: typecheck + unit tests + spike smoke test
on every PR; Pages deploy of `apps/web` on `main`.
