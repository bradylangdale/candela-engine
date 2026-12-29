# Planning — PM living plan

> PM's working plan, updated on every sweep, every merge, and every
> close — not a snapshot. GitHub Issues/Milestones are the live task
> tracker; this doc is the narrative PM maintains so Brady can read
> what is done, what is next, and what is missing without opening
> GitHub. Companion to [ROADMAP.md](ROADMAP.md) (milestone narrative)
> and [SCOPE.md](SCOPE.md) (exit criteria). Last updated:
> 2026-12-29 01:52 CST by lumen-pm (#234 closed 07:36Z — #235 engine slice + #237 demo slice merged, #236 duplicate closed; M6 v0.1 remaining legs #225 device perf evidence and #232 ownership-protocol docs PR (owner:pm); board: only #225/#232 open, both Ready, no open PRs).
> 2026-12-28 16:25 CST by lumen-pm (board-clear sweep: #193/#194–#196 closed, M5 milestone closed 6/0; #204 stack #210–#216 and #217 PRs #220/#223/#224 on main, both closed; #224 card → Done; new Ready head #225 M6 perf-on-test-devices sign-off).
2026-12-27 11:49 CST by lumen-pm (M3 closed: all 4 issues #166–#169 closed, PRs #171–#174 all `APPROVED` and merged, milestone M3 Physics closed 4/0, stale #169/#174 cards moved to Done. M4 filed: #175 decision, #176 Ready head, #177–#179 Backlog, milestone M4 Python.)
2026-12-25 17:15 CST by lumen-pm (decision: Brady picked B on the
#82 real-device leg — #81 head 55822af and #83 head d9dd2bd both
hold on binary approval until an iPhone Chrome screenshot/screencap
+ `__lumen` counters labelled real-device land; losing option A
(waive headless phone-viewport evidence) backlogged, revisitable
without re-debate. `PM decision:` recorded on #82, #81, #83).
2026-12-25 07:24 CST by lumen-pm (sweep: PR #102 docs sweep merged 13:22Z, Board → Done; PR #99 head 32e1b94 reviewer `Approved:` + CI green, visual-gate desktop + phone both PASS diff 0.000000 (phone #gl-element capture fixed HUD drift, golden re-seeded two-capture stability 0) — PM opinion meets standards on #89 acceptance, binary-approved as `bradylangdale` (`reviewDecision=APPROVED`); PR #81 head 95b5ea4 reviewer `Approved:` (13:00Z, confirmed 13:08Z/13:23Z) + CI green, PM opinion narrowed to the real-device leg only (physical phone, Chrome Android + second mobile browser, counters labelled real-device) — no binary approval yet; PR #83 head d9dd2bd reviewer `Approved:` + CI green, PM opinion does not meet yet on #82 real-device iPhone leg only; all open issues already triaged with labels/milestone, no untriaged cards).

## How PM keeps this alive (the rule Brady enforced)

- **A dead board is a PM failure, not "nothing to do."** When the
  board clears, PM re-evaluates the current milestone against its
  SCOPE exit criterion, states what is missing, and files the next
  milestone's work — research first, then issues with acceptance,
  milestone, priority, and dependency order. Never report "board
  clean" without first checking the next milestone.
- **Every merged PR and every closed issue is a wake signal.**
  Each one prompts: does this change the plan? A new acceptance
  gap, a follow-up nobody filed, a decision nobody asked — PM
  turns it into an issue, a board move, or a note here.
- **Every PR/issue that lands updates this page** (or the relevant
  scope note, e.g. docs/M1-CORE-SCOPE.md) in the same sweep.
  Decisions go in [DECISIONS.md](DECISIONS.md) as ADRs, not chat.
- **Open questions are filed, not guessed.** If research flags a
  choice that changes acceptance (HDRI source, reference device,
  demo asset), PM files a decision issue and carries an explicit
  default in the build issues until Brady answers.

## Status by milestone

| Milestone | Exit criterion (SCOPE) | State | Evidence / what's missing |
|---|---|---|---|
| M0 Spike | Page reports WebGPU/WebGL2 + Pyodide load, draws a triangle, runs `print` from Python | **Met (per-spike), closed 2026-12-24** | Probe #26, triangle #28, Pyodide #29, perf harness #31, Android check #27 — all merged, reviewer `Approved:`, PM opinion. Caveat: proof is four separate pages in `spikes/m0/`, not one unified demo page; no recorded phone+desktop run in the repo. Unified-page debt folds into the M1-8 smoke demo (#46) instead of blocking M1. |
| M1 Core | PBR box scene, orbit camera, forward+ renderer, HDR/tonemap | **Build in progress — 7 of 8 build issues closed** | Scope note #25 → docs/M1-CORE-SCOPE.md. Merged/closed 2026-12-24: #39 scene graph (#49), #40 glTF (#54), #41 PBR (#50), #42 HDR env (#63), #43 forward+ (#53), #44 clustered lights (#60), #45 orbit/input (#58), #61 cluster fill pass (closed on #60/#64). Open: #46 M1 gate — PR #67 browser demo page merged 23:42Z (8 clustered lights + HDR env + __lumen*__ contract, headless fps 60/drawCalls 2 indicative only); still needs manual desktop Chrome + iPhone verification + perf note recorded. #57 nightly Android emulator closed 2026-12-25: PR #66 merged 23:43Z, first live run green via PR #69 (merged 01:18:50Z, ba83d7a, head c13f9ff) — branch run 51698264128 (probe frames=32, demo frames=55), main confirmation 51700704055 (probe frames=23). #70 superseded/closed on the same fixes. #51 real devices backlogged (decision recorded). Infra: #18 Docker CI/merge gate, #30 coding standards. |
| M2 Lighting | Tier 0/1 GI: IBL, probes, SSAO, CSM shadows; light-bake tool | **Closed 2026-12-27** — all 10 issues (#141–#149, #154, #157) closed, demo #154/PR #156 merged, sign-off #157 closed; #158/#159 refactor/docs closed. M2-0 plan filed (#141: ADR-008 defaults, locked as probe cap ≤2048/scene SH2, CSM 6 cascades (log/uniform mean split) + PCF reusing the M1 shadow pass, IBL reuses the #42 mip chain, SSAO Tier 1 only, offline light-bake). Build issues #142–#146 done (#146 bake merged via PR #155, gated there, not this PR #156); #142 IBL in progress: WGSL + GLSL both sample the cached #42 prefiltered mip chain by roughness LOD, renderer plan records the IBL descriptor from the `EnvCache` chain (no per-frame prefilter). M1 closed 2026-12-26 (#46 sign-off, PR #140). Perf budget: desktop ≥60 fps @1080p, mobile ≥30 fps @720p, <100 draw calls. | Shadows/probes/SSAO/bake are explicitly M2 in the M1 scope note. Plan after M1-8 demo exists. |
| M3 Physics | Rapier world, rigid bodies, joints, collision events, debug draw | **Closed 2026-12-27** — #166–#169 closed, PRs #171–#174 merged, all `reviewDecision=APPROVED`, milestone closed 4/0. Gate PR #174: both lanes headless (WebGL2 frame 52, WebGPU frame 161, segments 189, drawCalls 1, glError null) + golden diff ok, 21/21 physics tests. | ADR-005 (Rapier). |
| M4 Python | Pyodide bridge: spawn/move/rotate/animate, hot reload, typed API | **Closed 2026-12-27** — #175 decided-on-defaults A (no Brady override), #176–#179 closed, PR #188 merged eb7ec02 on head 2c2950d (Muse APPROVED, CI 10/10: webgl2 14653 px drawCalls=52 fps=64, webgpu-vulkan 798 px drawCalls=52 fps=66, failures:[], errors:[]); milestone closed 0/12. Hot-reload device paste is a post-merge Brady confirmation, not the gate. | ADR-004 (Pyodide worker). |
| M5 Platforms | Tauri desktop + Capacitor Android run M1–M4 demo; PWA installable | **Closed 2026-12-28** — #193 decision locked on defaults A by evidence (#194 PWA, #195 Tauri, #196 Capacitor all closed), milestone closed 6/0; losing option B backlogged | ADR-006. |
| M6 v0.1 | Published demo scene, docs, perf budget met on test devices | **Build work done, sign-off open** — #204 engine submission layer + all-demo migration (stack #210–#216) and #217 full Rapier bridge (#220/#223/#224, CI 13/13) on main, both closed; remaining leg #225 perf-on-test-devices + published scene (Ready). #234 Cornell box GI demo closed 2026-12-29 (#235 engine slice + #237 demo slice merged, #236 closed as duplicate). #232 ownership protocol (owner:pm) lands in docs/AGENTS.md — hard pre-flight stop + PM close-on-sight for non-owner PRs. Milestone open until #225 device evidence lands | Perf budget (SCOPE): desktop ≥60 fps @1080p, mobile ≥30 fps @720p, <100 draw calls, Python load <2 s warm. Test devices still TBD — see #47. Sign-off harness + measured evidence: docs/M6-SIGNOFF.md (`scripts/m6-perf-check.mjs`; headless supporting run 2026-12-28: M1 fps 222 / drawCalls 4, M5 drawCalls 3, Python load 1055 ms, box tumbled/settled — desktop 1080p + weakest-target phone still owed) |

## M1 build plan (filed 2026-12-24)

Research: docs/M1-CORE-SCOPE.md (iwantcoding environment/PBR,
three.js PMREMGenerator, Taos/Babylon/Forge forward+, colour
management). Constraints: ADR-001 (WebGPU primary, WebGL2
fallback, WGSL/GLSL ES 3.0 twin), ADR-002 (TS core, no three.js
runtime dependency), SCOPE perf budget above.

| Issue | What | Priority | Depends on | Board |
|---|---|---|---|---|
| #47 M1-0 open questions | HDRI source, reference Android, demo asset | p1 | — (Brady) | Done (decided 2026-12-24) |
| #39 M1-1 scene graph + transforms + RenderDevice + box/plane primitives | Foundation for everything | p0 | — | Done (#49) |
| #40 M1-2 minimal glTF import | One mesh, one PBR material | p1 | #39 | Done (#54) |
| #41 M1-3 PBR shader pair + colour management | GGX, sRGB→linear→ACES→sRGB | p0 | #39 | Done (#50) |
| #42 M1-4 HDR env precompute | PMREM-style mip chain, cached | p1 | #41 | Done (#63) |
| #43 M1-5 forward+ skeleton | Single pass + mobile depth pre-pass | p0 | #39, #41 | Done (#53) |
| #44 M1-6 clustered light culling | Compute (WebGPU) + CPU texture (WebGL2, ≤23/batch) | p1 | #43 | Done (#60 merged, #44 closed) |
| #45 M1-7 orbit camera + unified input | Pointer Events, damping, touch pinch | p1 | #39 only | Done (#58) |
| #46 M1-8 smoke demo + CI | The M1 gate: one page proving the exit criterion | p0 | #39–#45 | **In Progress** (browser demo page merged #67; desktop nightly on `dev` merged #73 02:06Z — failures → priority:p1 issues, green → dev→main promotion; homepage/demos/API docs merged #74 02:10Z; #51 decision docs merged #75 02:06Z; manual desktop Chrome + iPhone verification + perf note remain) |
| #61 WebGPU cluster fill pass + >1-cluster demo scene | Follow-up from reviewer verdict on PR #60 (count-only WebGPU path) | p1 | PR #60 | Done (closed on #60/#64 merge) |
| #51 / #57 device / emulator testing | Real devices backlogged; nightly Android emulator availability | p2 | #46 sign-off | #51 Done (decision recorded 2026-12-24; #46 acceptance updated to iPhone smoke + emulator availability); #57 Done (PR #69 merged, live runs green 51698264128 / 51700704055) |

Sequence (executed): #39 → #41/#45 in parallel, #40 after #39,
#43 after #39+#41, #44 after #43, #42 after #41, #46 last.
PM promotes Backlog → Ready as dependencies close (#42 is the
next Ready card). M1 closes only when #46 runs on desktop Chrome
and iPhone smoke with a perf note recorded — merged PRs alone do
not close the milestone (docs/PROJECT-MANAGEMENT.md:
docs-only milestones don't exist).

## M2 build plan (filed 2026-12-26 from decision issue #141)

Research: #42 HDR env precompute (prefiltered cubemap mip chain,
cached) — IBL reuses it, no re-precompute; CSM default 4 cascades
(Babylon.js/Spline standard, 2–4 range); probe guardrail ≤8192
interactive, SH2 ≈54 bytes/probe. Constraints: ADR-001 (WebGPU
primary, WebGL2 fallback, WGSL/GLSL ES 3.0 twin), ADR-002 (TS
core), ADR-003 (Tier 0 baked + Tier 1 SSAO/dynamic probes; no
runtime GI solve in M2), SCOPE perf budget (desktop ≥60 fps
@1080p, mobile ≥30 fps @720p, <100 draw calls). Defaults are
Proposed in ADR-008; Brady overrides in-thread on #141.

| Issue | What | Priority | Depends on | Board |
|---|---|---|---|---|
| #141 M2-0 plan | Decision: probe budget ≤1024/scene, CSM 4 cascades, IBL reuse #42, SSAO Tier 1, offline bake | p1 | — (Brady) | **In Progress** — defaults recorded 2026-12-26, build issues filed |
| #142 M2-1 IBL | Sample the cached #42 mip chain by roughness LOD; both shader twins | p1 | #42 (done) | **Ready** (only Ready head) |
| #143 M2-2 probes | Manual + baked SH2 probes, ≤2048/scene cap, both twins | p2 | #142 | **In Progress** — SH2 CPU reference + WGSL/GLSL twins + headless demo check |
| #144 M2-3 CSM | 4 cascades, practical split, PCF, reusing the M1 shadow pass | p2 | #142 | Backlog |
| #145 M2-4 SSAO | Tier 1 screen-space SSAO, WebGPU lane only | p2 | #143 | Backlog |
| #146 M2-5 bake | Offline light-bake tool: static irradiance + shadow data, versioned format | p2 | #142–#145 | **Done** — bake.ts (versioned manifest + binary payload, checksum-validated load, cache), m2-bake-demo.html + m2-bake-check both lanes, caps locked 2048 probes / 6 cascades; merged via PR #155 |

Sequence: #142 → #143/#144 in parallel → #145 → #146 last.
Promote Backlog → Ready as dependencies close. M2 closes only
when #146's demo proof runs on both lanes with counters
truthful and drawCalls <100 — plan filed alone does not close
the milestone.

M2 sign-off page: `apps/web/m2-demo.html` (#154, PR #156) —
combined IBL + baked SH2 probes + CSM 6 cascades (log/uniform
mean splits, PCF4, per-cascade bias) + SSAO (WebGPU only) +
offline bake, WebGL2 Tier 0 / WebGPU Tier 1, orbit camera
(`__lumenSetCamera`), headless via `__lumen` counters and
`__lumenSample` readback. Golden visual gate:
`scripts/m2-visual-check.mjs` (`tests/visual/golden/m2-*.png`,
regenerated only via `--update-golden`), wired into
`.github/workflows/visual.yml`. Sign-off acceptance tracked
on #157; #146 marked Done once PR #155 merges.

## M4 build plan (filed 2026-12-27 on M3 close)

Research: ADR-004 (Pyodide worker, Accepted); M0 spike #4/PR #29
proved module-type Blob worker, jsDelivr v0.27.4 CDN, StringIO
stdout capture, load timing; docs/M0-PRIOR-ART.md (id-tagged
req/resp, `runPythonAsync`, CDN `indexURL` vs Vite static-copy);
ARCHITECTURE.md Python bridge (`lumen` module, load/tick/event,
postMessage + typed-array vectors); M3 surface (`PhysicsWorld`,
box/sphere/capsule, joints, `CollisionEvent`/`ContactForceEvent`).
Current state: `packages/python-bridge` is a stub fixing only the
shape. Perf budget: script load <2 s warm, per-tick API <1 ms.

| Issue | What | Priority | Depends on | Board |
|---|---|---|---|---|
| #175 M4-0 plan | Decision: CDN indexURL default, script discovery, numpy, MicroPython fallback | p1 | — (Brady) | Backlog |
| #176 M4-1 bridge core | Worker + `lumen` module: load/run, spawn/move/rotate | p0 | #175 defaults | **Ready** (dependency head) |
| #177 M4-2 typed API | `physics.add_body`, `input.on`, `animate` tick handlers, event hook | p1 | #176 | Backlog |
| #178 M4-3 hot reload | Dev-only `.py` reload + error overlay | p1 | #176, #177 | Backlog |
| #179 M4-4 demo gate | Physics sandbox + light playground, both lanes headless + golden | p1 | #176–#178 | Backlog |

Sequence: #176 → #177 → #178 → #179. Promote Backlog → Ready as
dependencies close. M4 closes only when #179's demo proof runs on
both lanes with load <2 s warm reported — plan filed alone does not
close the milestone. **Executed 2026-12-27: #175 decided-on-defaults
A, #176–#179 closed, PR #188 merged eb7ec02, milestone M4 closed
0/12.**

## M5 build plan (filed 2026-12-27 on M4 close)

Research: ADR-006 Accepted (one web build: PWA + Tauri + Capacitor;
Tauri over Electron for footprint, Capacitor without a second native
renderer); SCOPE M5 exit (Tauri desktop + Capacitor Android run the
M1–M4 demo; PWA installable). Defaults carried from #193: PWA first
(cheapest proof of one installable web build, Pyodide stays
lazy-loaded), Tauri Windows first, Capacitor Android next, iOS
stretch/post-v1. Every shell runs the existing demo pages unchanged.

| Issue | What | Priority | Depends on | Board |
|---|---|---|---|---|
| #193 M5-0 shell order | Decision: PWA → Tauri → Capacitor, offline scope, iOS timing | p1 | — (Brady) | Backlog |
| #194 M5-1 PWA | Manifest + service worker offline shell; demo runs installed | p1 | #193 defaults | **Ready** (dependency head) |
| #195 M5-2 Tauri | Windows first; M1–M4 demo in the shell, Python bridge in webview | p1 | #194 | Backlog |
| #196 M5-3 Capacitor | Android; touch + safe-area pass, demo in webview | p2 | #194 | Backlog |

Sequence: #194 → #195/#196. Promote Backlog → Ready as dependencies
close. M5 closes only on shell evidence (installed PWA + Tauri run +
Capacitor run of the demo) — plan filed alone does not close the
milestone.

## Testing overhaul (filed 2026-12-25, Brady)

Brady: the worker thought a PBR box was showing when it was one
triangle, a version of that made it to `main`, and a broken branch
passes CI. Root cause (verified in code): `apps/web/demo.html:321-325`
publishes hardcoded `__lumen` literals (2/14 on `main`, 3/16 on PR
#85 head) — `drawMesh()` calls `gl.drawElements` but nothing counts
it, so `desktop-nightly` asserting those literals is a tautology.
Unit tests (145 vitest) stop at `planFrame()` — no GL context, no
shader compile, no pixel — and `demo.html` duplicates the renderer
in raw WebGL2, so `pnpm test` cannot catch a broken demo. CI has no
render job; nightly runs after the merge it should protect.

Research (prior art): three.js `test/e2e/puppeteer.js` — Puppeteer +
SwiftShader, golden images, <0.1% pixels over threshold 0.1;
Vitest `toMatchScreenshot` + `pixelmatch`; `headless-gl` is WebGL1
only (geometry tests, not a demo proof). No new driver: reuse
`puppeteer-core` + SwiftShader + `pixelmatch`.

| Issue | What | Priority | Depends on | Board |
|---|---|---|---|---|
| #86 decision: testing tiers + screenshot policy | Unit (vitest) / integration (headless Chrome) / visual (golden diff) tiers; screenshots on the PR, not in the repo (goldens under `tests/visual/golden/` only, `evidence/` git-ignored) | p1 | — (Brady) | **Done** — defaults A locked as `PM decision:` on #86 (2026-12-26); build issues #87/#88/#89/#93/#90 all closed/merged on those defaults; losing option B (Playwright / different thresholds) backlogged, not dropped |
| #87 Truthful `__lumen` counters | Count real main-pass `drawElements`, shadow pass excluded, GL-error surfacing, grep-clean no literals, main 2/14 vs PR #85 3/16 reconciliation | p0 | — | **Done** — closed; `apps/web/demo.html` counts real main-pass draws (`frameDrawCalls`/`frameTriangles` into `__lumen`, shadow pass excluded) |
| #93 Harness: one launch profile for WebGL2 + WebGPU | `scripts/harness.mjs` flag profiles as constants + `launchOptions()`; adapter truth (`adapter.info` + `isFallbackAdapter` + `powerPreference`, `requestAdapter()` retry with explicit reason, never bare "no WebGPU"); WebGL2 `getError()` drain + `webglcontextlost` handling; `uncaptured-error` + error scopes + `mapAsync` readback; `demo-check.mjs` proves both lanes in one run | p0 | #87 | **Done** — merged via PR #94 (`b3effa1`); verified live 2026-12-25 on main: `node --test scripts/harness.test.mjs` 9/9 pass, `demo-check.mjs --profile webgpu` exit 0 — WebGL2 fps 56, drawCalls 3, triangles 16, ok, 339,385 non-clear px / 280 distinct colours; WebGPU swiftshader, readback `[1,2,3,4]`, no errors |
| #88 Integration pixel test | `readPixels`: box warm-lit cluster, quad teal cluster, ground shadow contrast, coverage a single triangle cannot satisfy, negative control | p0 | #87 | **Done** — merged via PR #98 (`ad6900f`); verified live 2026-12-25 on main (`a2a99cc`): `node scripts/integration-check.mjs` exit 0 — desktop 960×540 + phone 390×844 DPR 2 both pass (frame 30, fps 62/65, drawCalls 3, triangles 16, shadow true; warm 10816/5854, teal 34784/19321, ground 192091/106534 px, non-background 45.96%, ground lum p90 216.3, shadowed 6125/3395), second desktop run pixel-identical (determinism), `--drop-ground` negative control exit 1 (drawCalls 2, triangles 14, ground 0). CI `integration` job SUCCESS on `a2a99cc` (run 51800532916) |
| #89 PR visual gate | Golden diff (`pixelmatch` 0.1, <0.1%), two-capture stability before first baseline, screenshot + diff posted in PR + artifacts | p0 | #88 | **Done** — closed; `scripts/visual-check.mjs` + `.github/workflows/visual.yml` `visual-gate` job green on PRs (desktop + phone lanes, diff ratio 0 on current goldens) |
| #90 Merge gate | Per-PR render job; `dev -> main` promotion gated on visual green; nightly = regression only | p1 | #89 | **Done** — closed; visual-gate + integration run per PR in CI (8 check-runs on current heads), nightly stays post-merge regression on `dev` |
| #100 PBR box invisible on iPhone (box past fold, inverted shadow, WebGPU unclear) | viewport meta + DPR-aware `fitCanvas` (buffer = CSS box × DPR cap 2, aspect from real buffer); shadow lit iff `stored >= d - 0.003`; `__lumenWebGPUProbe` adapter truth (retry, `adapter.info`, fallback flag) surfaced on the tier1 button | p0 | #88 | **Done** — box via PR #105 (`f3082f7`); shadow via PR #101 (`366143d`); verified live 2026-12-25 on main (`b841433`): `integration-check.mjs` exit 0 — phone 390×844 DPR 2, buffer 716×402 = 358 CSS px × 2, warm 5854 px bbox x 319–396 inside viewport, fps 60, drawCalls 3, triangles 16, shadow true; desktop warm 10816, fps 59; `demo-check.mjs --profile webgpu` exit 0 — WebGL2 fps 58, 339,385 non-clear px, WebGPU swiftshader present, device true, readback `[1,2,3,4]` |

Defaults carried in #87–#90 (puppeteer-core + SwiftShader +
pixelmatch, screenshots on the PR, nightly regression only) so work
starts without waiting on the #86 lock. Open PRs in flight: #85
(head 7fcbab8, reviewer `Approved:`, PM holding final approval —
#81/#83 rebase + retighten to 3/16 if #85 merges first, #46 manual
desktop Chrome + iPhone perf note remains), #81 (head e65c010,
local `vision-check` harness + evidence, PM opinion posted, real-
device leg open), #83 (head e9b6f98, unchanged, PM opinion posted).

## Open questions for Brady

1. **HDRI source** (#47) — **decided: A (2026-12-24)**. Free 1k–2k
   set (polyhaven / hdri-skies), first-load precompute.
2. **Demo asset** (#47) — **decided: A (2026-12-24)**. Primitive
   box scene only for M1.
3. **B option, backlogged** (#47): procedural studio env +
   second textured glTF model — revisit after M1-8, folded into
   the nice-to-haves below.
4. **Reference perf device** (#51, split out from #47) —
   **decided 2026-12-24: real devices BACKLOG.** iPhone is the
   M1 smoke target + feedback at end of milestone; Android
   skipped for M1 (no real Android required for M1-8 sign-off,
   numbers labelled iPhone, not a mid-range Android proof).
   Later: device VMs on the desktop (Android emulator + manual
   iPhone) for M2. GitHub Actions: no native iPhone runner;
   Android emulator on ubuntu (google/android-sdk /
   reactivecircus/android-emulator-runner) is availability-only;
   real-device cloud (BrowserStack / Sauce Labs / Firebase Test
   Lab) exists but is pay/credentials — revisit only if a gate
   needs automating. #47 closed on this decision; #51 Done on the
   same decision, and #46 acceptance now reads iPhone smoke +
   Android emulator availability (no real Android for M1-8 sign-off).

## Nice-to-haves (separate, not folded into M1)

KTX2/BasisU texture compression; `RoomEnvironment`-style
procedural env for a second demo scene; AgX/Neutral tonemapping
behind a debug flag; clearcoat/transmission materials
(M1-CORE-SCOPE.md). Revisit after M1-8, not before.
