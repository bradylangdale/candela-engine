# M1 perf note — #46 M1-8 smoke demo

Budget (docs/SCOPE.md): desktop ≥60 fps @1080p, mobile ≥30 fps @720p,
<100 draw calls. The gate is manual and infrequent (PM, 2026-12-24):
Brady runs it himself at the end of the milestone; no nightly
real-device gate, no per-PR perf check. PM hands over a testable demo
page + `window.__candela*__` counters; Brady reports fps/draw-calls on
iPhone (and desktop if useful); PM records the numbers here and
closes the milestone.

## Headless-verified (2026-12-26)

- `apps/web/demo.html` in headless Chrome (SwiftShader, WebGL 2.0):
  30 frames via `scripts/demo-check.mjs --profile webgpu-vulkan`
  (2026-12-26, main `e218e1d`): `__candela = {fps: 49, drawCalls: 4,
  frame: 30, triangles: 3952, ok: true, shadow: true, error: null,
  errors: []}`; pixelCheck 356,597 non-clear pixels / 867 distinct
  colours; WebGPU lane probe present (SwiftShader fallback,
  high-performance, readback [1,2,3,4], no errors). A prior run on
  main `3310742` gave fps 48 with identical pixelCheck. `__candelaMonkey`
  proves the runtime glTF loader: `Suzanne`, vertexCount 11808,
  triangleCount 3936, scale 0.6, offset [-1.6, -0.6152345895767212, 0]
  (left of the cube, on the ground), material baseColor
  [0.55, 0.10, 0.90] / metalness 0.3 / roughness 0.5 (the PM-flagged
  deviation from addendum 8102056200, recorded on PR #138).
  `DEMO_JSON`/`PERF_JSON` published at frame 30.
  Prior main-pass evidence (2026-12-26, main `656fda7`,
  `--profile webgpu`): fps 55, drawCalls 3, triangles 16, pixelCheck
  353,766 / 288 — the pre-monkey scene; a repeat run then gave fps 60
  with identical pixelCheck. fps varies run-to-run under SwiftShader;
  the render itself is deterministic. The `--profile webgpu-vulkan`
  CI profile runs locally on this Windows host when `CHROME_PATH`
  points at the installed Chrome (puppeteer-core rejects the MSYS
  `/c/...` spelling — use `C:/...`).
  SwiftShader fps is a software-render sanity number, not a device
  measurement — it proves the page runs, draws, and publishes the
  contract; it does not prove the ≥60 fps desktop budget.
- Headless engine tests (`packages/engine/src/smoke-demo.test.ts`):
  Tier 1 WebGPU single pass, HDR `rgba16float`, 2 draw calls;
  Tier 0 WebGL2 depth pre-pass + main, LDR ACES, 2 draw calls each;
  clustered lights over >1 cluster on both backends with identical
  assignment; cached #42 env feeds metal vs dielectric.
- Draw calls: **4** (box 12 + glTF quad 2 + ground 2 + Suzanne monkey
3936 = 3952 triangles, main pass only; shadow pass excluded) — well
under the <100 budget on both tiers, headless-verified 2026-12-26 on
main `e218e1d`.

## Sign-off record (2026-12-26) — both legs recorded

Per Brady (comment 8102001768), the desktop leg is run by the agent
on this machine and Brady confirms only on iPhone. Both are now
recorded; PM closes #46 / M1 on this evidence, not on merged PRs
alone.

| Device | Resolution | fps | draw calls | Date / notes |
|---|---|---|---|---|
| Desktop Chrome | 1080p | 49 (SwiftShader headless) | 4 | agent-verified 2026-12-26 on main `e218e1d` — `demo-check --profile webgpu-vulkan` ok:true, failures:[], triangles 3952, pixelCheck 356,597 / 867, WebGPU readback [1,2,3,4]; software-render sanity number, not a device measurement (see above) |
| iPhone smoke | — | — (not reported) | — (not reported) | passing — Brady, 2026-12-26 22:09Z, issue comment 8104475245 ("iPhone test is passing!"), after PR #137 merged; labelled iPhone, not a mid-range Android proof |

Open `apps/web/demo.html`, wait for `PERF_JSON` in `#out`, then
record `fps`/`drawCalls` from `window.__candela` (fps, drawCalls,
frame, triangles) in the table above. Android is deferred (#51,
Backlog); device VMs / GitHub Actions emulator evaluation is M2.
