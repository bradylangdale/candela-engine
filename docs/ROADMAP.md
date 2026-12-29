# Roadmap

> Companion to [SCOPE.md](SCOPE.md). GitHub Issues/Milestones are
> the live tracker; this doc is the narrative version. Milestone
> numbers on GitHub mirror the M0–M6 below.

## M0 — Spike (exit: capability page works everywhere) — met per-spike, closed 2026-12-24
- [x] WebGPU / WebGL2 detection + feature probe (compute, HDR, MSAA) — #2/PR #26
- [x] Triangle via raw WebGPU + raw WebGL2, same scene — #3/PR #28
- [x] Pyodide hello: `print`, spawn a Python-side object — #4/PR #29
- [x] Perf harness: fps, frame time, memory readout — #5/PR #31
- Caveat: proof is four separate pages in `spikes/m0/`, not one unified demo; see docs/PLANNING.md.

## M1 — Core renderer — scoped (#25 → docs/M1-CORE-SCOPE.md), build issues #39–#47, see docs/PLANNING.md
- [x] Scene graph, transforms, mesh loading (glTF boxes/primitives) — #39/PR #49, #40/PR #54 (2026-12-24)
- [x] Forward+ renderer, PBR materials, HDR env/IBL — #41/PR #50, #43/PR #53, #42/PR #63, #44/PR #60, #61 (2026-12-24)
- [x] Orbit + first-person camera, input (mouse/keyboard/touch) — #45/PR #58 (2026-12-24)
- [x] CI: typecheck, unit tests, Pages demo — #18, #30, #32
- [ ] Smoke demo proving the exit criterion — #46 (M1 gate; browser demo page merged #67, headless fps 60/drawCalls 2 indicative only; needs manual desktop Chrome + iPhone verification + perf note). Nightly Android emulator closed via #66 + #69 (#57; live runs green 51698264128 / 51700704055)

## M2 — Lighting & GI — closed 2026-12-27 (all issues #141–#149, #154, #157 closed; demo #154/PR #156; sign-off #157)
- Plan filed 2026-12-26: decision issue #141, build issues #142–#146 (only #142 Ready; rest Backlog). Defaults (ADR-008 Proposed): IBL reuses the #42 prefiltered mip chain; probe budget ≤1024/scene, manual + baked; CSM 4 cascades reusing the M1 shadow pass; SSAO Tier 1 only; offline bake. Tier 0/1 only — no Tier 2, no dynamic probes in M2.
- [ ] IBL from the #42 prefiltered mip chain — #142
- [x] Light probes (manual + baked) + offline bake (lightmaps) — #143, #146 (bake.ts + m2-bake-demo both lanes; 2048 cap / 6 cascades)
- [ ] Cascaded shadow maps + PCF (4 cascades) — #144
- [ ] SSAO (Tier 1, WebGPU) — #145
- [ ] Tier 2 compute reflections (WebGPU, desktop) — post-M2 stretch, not in #142–#146
- M2 sign-off page: `apps/web/m2-demo.html` (#154/PR #156) — combined IBL + probes + CSM 6 + SSAO (WebGPU) + bake on both lanes, WebGL2 Tier 0 / WebGPU Tier 1, orbit camera, golden visual gate (`scripts/m2-visual-check.mjs`).

## M3 — Physics — closed 2026-12-27 (#166–#169 closed, PRs #171–#174 all APPROVED, milestone closed 4/0)
- [x] Rapier world, fixed-step accumulator, interpolation — #166 (PR #171)
- [x] Bodies/colliders/joints — #167 (PR #172)
- [x] Collision events — #168 (PR #173)
- [x] Debug draw + physics-driven camera demo (M3 gate) — #169 (PR #174)

## M4 — Python scripting — closed 2026-12-27 (#175 decided-on-defaults A, #176–#179 closed, PR #188 merged eb7ec02, milestone 0/12)
- [x] PythonBridge worker + `lumen` module — load/run, spawn/move/rotate — #176
- [x] Typed API: `physics.add_body`, `input.on`, `animate` tick handlers — #177
- [x] Hot reload (dev) + error overlay — #178
- [x] Demo gate: physics sandbox + light playground, both lanes + golden — #179

## M5 — Platforms — closed 2026-12-28 (#193 decision A, #194 PWA / #195 Tauri / #196 Capacitor closed, milestone closed 6/0)
- [x] PWA (installable, offline) — #194
- [x] Tauri desktop (Windows first, then macOS/Linux) — #195
- [x] Capacitor Android, then iOS; touch + safe-area pass — #196

## M6 — v0.1 — build work done, sign-off #225 Ready
- [x] Published demo scene via engine submission layer — #204 (stack #210–#216), full Rapier bridge #217 (#220/#223/#224)
- [ ] Perf budget verified on test devices — #225
- [ ] v0.1.0 release notes, changelog

## Post-v1 stretch
- Editor MVP, compute GI accumulation, audio, iOS polish, multiplayer spike
