# Shading audit — unified shading path (#319)

Audit date: 2026-12-31. Source of truth: `packages/engine/src/submission.ts`
(`SubmissionShading` type), `submission-uniforms.ts` (`modeOf` numbering),
`submission-shaders.ts` (one shared shading-mode switch per lane: WGSL
WebGPU and GLSL WebGL2 mirrors). Demo usage grepped from `apps/web/*.html`.
ADR-009 invariant: one unified shading path, no mutually-exclusive mode
per feature — direct + shadow + GI + IBL + tonemap must compose.

## Mode numbering

| Mode | Number | Demos using it |
|---|---|---|
| `lit` (default) | 0 | pool-demo, m5-demo, tumbling-box-demo |
| `unlit` | 1 | m2-ssao-demo, physics-demo |
| `sh2` | 2 | m2-bake-demo, m2-probes-demo |
| `ibl` | 3 | m2-ibl-demo |
| `combined` | 4 | m2-demo |
| `pbr` | 5 | alpha-demo, demo.html, texture-demo |
| `gi` | 6 | cornell-box-demo |
| `merged` | 7 | merged-demo, sponza-demo |

## Coverage per mode (WGSL switch, GLSL mirror identical)

| Mode | Direct | Shadow | GI / probe | IBL / env | Tonemap (ACES) | Emissive |
|---|---|---|---|---|---|---|
| `lit` | point light, Blinn spec | cube point shadow (#250) | — | — | — | shared tail |
| `unlit` | — | — | — | — | — | shared tail (fallthrough: base only) |
| `sh2` | ambient floor only | — | SH2 probe grid, Chebyshev-weighted | — | — | shared tail |
| `ibl` | ambient floor only | — | — | env diffuse + specular prefiltered | — | shared tail |
| `combined` | CSM key light | CSM cascade shadow | SH2 probe term | env diffuse + specular | — | shared tail |
| `pbr` | point light (metal/rough aware) | CSM cascade shadow | — | — | ACES + sRGB OETF | textured emissive map |
| `gi` | point light | cube point shadow on direct term only | probe-grid irradiance (unshadowed) | — | — | shared tail |
| `merged` | CSM key + point light | CSM cascade on direct term only | probe-grid GI (unshadowed) | — (env/fill deferred, stated in #262) | ACES + sRGB OETF | textured emissive map |

Shared tail (all modes): IGN dither ±0.5/255 and emissive add
(`u.emissive`, textured when flag 8 present).

## Gaps

1. **No single mode composes everything.** `merged` is closest
   (direct + shadow + GI + ACES) but has no IBL/env term; `combined`
   has IBL + GI + shadow but no ACES tonemap; `pbr` has shadow + ACES
   but no GI/IBL. The unified path is therefore still a set of
   mutually-exclusive modes, not one compositional path. Owner: worker
   — follow-on slice: env/fill term in `merged` + ACES in `combined`,
   or a `SubmissionShading` flags model. Filed as #355
   (env-in-merged + ACES-in-combined). Do not shrink the spec to
   claim unification from any one mode.
2. **GI term is unshadowed in `gi`/`merged`** by design (probes already
   integrate occlusion/bounce) — stated in shader comments; audit
   confirms this is intentional, not a missing shadow pass.
3. **Tonemap only in `pbr`/`merged` (resolved #356).** Decided:
   scene-level flag, not a mode property — `SubmissionScene.tonemap`
   (default false) packs at slot 107 (`u.tonemap` WGSL / `uTonemap`
   GLSL) and both lanes apply the same ACES + sRGB tail after the
   mode switch for every mode except `pbr` (5) / `merged` (7), which
   keep their baked ACES. Emissive stays additive after the tail.
   `lit`, `gi`, `combined`, `ibl`, `sh2`, `unlit` now gain ACES
   on demand without changing the shading mode.
4. **Sky-on-miss / directional in GI** (#319 acceptance) is present in
   the probe re-trace path (#350 dispatch/WGSL, #348/#344 planner),
   not in any shading mode yet — the GI shader samples baked probe
   radiance only. Sky/directional relight must land as a probe-update
   change, not a new shading mode.

## What this audit does not claim

- No demo was re-rendered for this audit; coverage is read from the
  shared switch in both lanes (WGSL lines 239–441, GLSL mirror
  594–977) and `modeOf` in `submission-uniforms.ts`. A visual
  re-verification per mode is a follow-on, not done here.
- `warmup.html`, `python-bridge.html`, `m4-demo.html`, `m5-demo.html`
  (partial) and `alpha-demo.html` were grepped; only shading-bearing
  scenes are listed above.

Refs #319 (partial slice: audit table only; sky/directional/emissive
relight slices are separate).
