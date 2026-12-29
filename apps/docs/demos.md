---
title: Demos
---

Every demo below runs from this site — the same pages used for product
verification. The M1 smoke demo publishes `window.__lumen*` counters and a
final `DEMO_JSON`/`PERF_JSON` line; the M0 spikes publish their `*_JSON`
contract the same way. Demos render through the engine submission
layer (#204); the M0 entries are labelled raw capability probes —
they prove the platform underneath the engine and stay raw by design.

| Demo | What it proves | Issue |
|---|---|---|
| [Cornell box GI demo](../demos/cornell-box/index.html) | Scene-capture probe-grid bake + `gi` shading: red/green colour bleeding from engine geometry, GI on/off, intensity sliders, drag orbit | #234 |
| [Tumbling Box Playground](../demos/tumbling-box/index.html) | Tilted box tumbles and settles on the real engine + Rapier; drop/spin/gravity sliders, revolute/spring/rope joints | #229 |
| [M5 dynamic lighting + Python](../demos/m5/index.html) | Editable Python script with Run/Re-run: drop physics boxes, orbit the light from Python | #202 |
| [M4 Python bridge demo](../demos/m4/index.html) | Pyodide worker + `lumen` module: Python spawns, moves, and rotates a box | #176 |
| [M3 physics demo](../demos/m3/index.html) | Rapier debug draw + physics-driven camera on both lanes — the M3 gate | #169 |
| [M2 combined demo](../demos/m2/index.html) | IBL + probes + CSM + SSAO + offline bake on both lanes — the M2 sign-off page | #154 |
| [M2 IBL](../demos/m2/ibl.html) | Image-based lighting, prefiltered mip chain | #142 |
| [M2 light probes](../demos/m2/probes.html) | SH2 light probes (manual + baked) | #143 |
| [M2 SSAO](../demos/m2/ssao.html) | Tier 1 screen-space ambient occlusion (WebGPU) | #145 |
| [M2 light bake](../demos/m2/bake.html) | Offline bake consumed at runtime | #146 |
| [M1 smoke demo](../demos/smoke/index.html) | PBR box + glTF quad, orbit camera, forward+, HDR env — the product-verification page. | #46 |
| [M0 capabilities (raw probe)](../demos/m0/capabilities.html) | WebGPU/WebGL2, compute, HDR and MSAA detection. | #2 |
| [M0 triangle (raw probe)](../demos/m0/triangle.html) | Same triangle via raw WebGPU and raw WebGL2. | #3 |
| [M0 Pyodide (raw probe)](../demos/m0/pyodide.html) | Real CPython in a Web Worker — the Python scripting proof. | #4 |
| [M0 frame-time harness (raw probe)](../demos/m0/perf.html) | fps, p50/p95/max frame time and JS heap. | #5 |
