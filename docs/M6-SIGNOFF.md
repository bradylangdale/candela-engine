# M6 sign-off — #225

Status: **build work done, sign-off open.** This record is the
evidence leg for the M6 exit proof (#225); the milestone stays open
until the phone leg below lands with a named weakest-target device.

## What was verified (measured, 2026-12-28)

`scripts/m6-perf-check.mjs` — reuses the `scripts/harness.mjs` launch
profiles over a plain static server (same shape as published hosting),
driving `apps/web/demo.html` (M1 PBR) and `apps/web/m5-demo.html`
(M5 physics). It asserts visible behaviour, not just counters:
non-clear pixel readback on M1, canvas non-background pixels on M5,
and the M5 box falling, tumbling, and settling.

| Leg | Result | Evidence class |
|---|---|---|
| M1 PBR scene, WebGL2 main pass | fps 222, drawCalls 4, triangles 3952, `ok: true`, 356,596 non-clear pixels | supporting — `webgpu-native` profile on this host, but `requestAdapter()` returned null after 3 attempts, so the fps number is the WebGL2/ANGLE path, **not** a claimed WebGPU real-device fps |
| M1 draw calls | 4 (< 100) | pass |
| M5 physics demo | box fell from y=2.5, settled at restY ≈ -0.00006, rotated (tumbled), drawCalls 3, 206,027 non-background pixels | supporting — WebGL2/SwiftShader headless |
| Python (Pyodide 0.27.4) load | 1055 ms (< 2 s) | pass — as reported by the worker on first init; a warm re-ping returns the same cached value |
| M5 draw calls | 3 (< 100) | pass |

Named test devices:

- Desktop: Windows 11, NVIDIA GeForce RTX 4070 Ti SUPER, headless
  Chrome (Playwright Chromium 1260) via `CHROME_PATH`. The native
  profile did not enumerate a WebGPU adapter in this headless run
  (cold-start / Vulkan loader class, per `classifyAdapterNull`);
  the WebGPU lanes are covered by CI (`scripts/demo-check.mjs`
  webgpu / webgpu-vulkan).
- Phone: **TBD — weakest-target not yet named** (see #47 pattern).
  A stronger phone counts only as labelled stronger-phone evidence.

## Still open before M6 closes

1. Desktop ≥60 fps @1080p on a real device — headless evidence above
   is 222 fps at the 960×540 profile window; a Brady device paste at
   1080p is the confirmation (post-merge, per #225).
2. Mobile ≥30 fps @720p on the named weakest-target phone.
3. PM closeout comment citing device evidence + PRs, then milestone
   M6 v1.0 closed.

Do not gate the code fix on `ok: true` from an environment with no
adapter — the WebGL2 fallback lane is the proof when the adapter is
absent.

## Reproduce

```sh
export CHROME_PATH=<chrome or chromium>
node scripts/m6-perf-check.mjs --profile webgpu-native \
  --window-size 1920,1080 --accept-headless \
  --device-label "Windows 11, NVIDIA GeForce RTX 4070 Ti SUPER" \
  --out evidence/m6/m6-perf-check.json
python3 scripts/build-docs.py --check   # Node >= 22.23.4
```

A `claimed: true` desktop fps requires all claim gates: non-software
adapter (vendor/device/architecture strings, not only
`isFallbackAdapter`), window >=1920x1080 (set via `--window-size` /
viewport; the demo CSS caps the canvas backing at 960px), a named
`--device-label`, `--accept-headless` for headless runs, and sustained
fps measured over frames 30->150 (not one interval). Otherwise the
fps is recorded as supporting only.

CI lanes for the underlying demos already exist (`demo-check`,
`m5-demo-check`, `static-demo-check`); this check adds the #225
budget labelling and the two-demo perf table in one run.
