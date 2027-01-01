# Phase 2 audit — dead-code / twin / generated-file / bundle-size (#258)

Slice 1 of #258: audit only, plus the one safe sync-gate fix the audit
surfaced. Deletions land as separate small PRs (smallest first); nothing
here deletes code. LOC counts are from `wc -l` on `main` at audit time.

## Audit table

| Candidate | Evidence | Verdict |
| --- | --- | --- |
| `packages/engine/src/scene-helpers.ts` (914 lines) | 35 exports; every one is used by a demo import, a unit/parity test, or internally (verified by grep + import scan). No export is dead. Twins typed modules `math`/`camera`/`ssao`/`probes`/`env`/`gltf` for the static-demo bundle; parity-locked by `scene-helpers-parity.test.ts` (#244 S5). `index.ts` deliberately does not re-export it — it is the `apps/web/engine.js` artifact surface, not the typed API. | keep-with-reason: demo-facing facade. Convert to delegation only in a dedicated slice; parity tests retarget to the surviving implementation, never delete the tests first. |
| `packages/python-bridge/src/plan.ts` | `api.ts` imports `Vec3` type from it; `index.ts` re-exports it; `plan.test.ts` covers it. Not dead. | keep |
| `packages/engine/src/index.test.ts` | Was version-regex only; already expanded to an export-surface test (#244 S8). | keep (done) |
| `packages/engine/src/renderer.ts` (421) / `smoke-demo.ts` | `smoke-demo.ts` imports typed modules (`clusters`, `env`, `gltf`, `node`, `pbr`, `primitives`, `renderer`) — delegates, does not twin. `renderer.ts` is the typed renderer consumed by `smoke-demo` and `submission.ts`'s plan shape. No duplicated surface found. | keep (dedupe already delegated) |
| `physics.test` split (#244 S8 leftover) | No `physics.test.*` exists in `packages/` — physics coverage lives in `packages/physics/src/physics.ts` + `build-physics-web` sync. Nothing to split. | none — no file |
| `packages/engine/src/submission.ts` (3,071) | Decomposition is #256's branch (`feat/256-submission-decomposition`), in flight. Do not audit-delete what #256 extracts. | defer to #256 |

## Generated-file inventory

| Artifact | Generator | CI sync gate | Mutation proof |
| --- | --- | --- | --- |
| `apps/web/engine.js` (181,512 B) | `node scripts/build-engine-web.mjs` (transpiles `submission-uniforms`, `textures`, `submission`, `gi`, `scene-helpers`) | `ci.yml` check lane: `node scripts/build-engine-web.mjs --check` | `--check` exits 1 when a source is edited without regenerating (observed live: dirty #260 sources → exit 1) |
| `apps/web/physics.js` (61,299 B) | `node scripts/build-physics-web.mjs` (from `packages/physics/src/physics.ts`) | **was missing — added in this PR** (`ci.yml` check lane) | hand-appended comment → `--check` exit 1; restore → exit 0, `git diff` empty |
| `apps/web/shared.js` (13,779 B) | none — hand-maintained M2 demo helpers | none needed; `demo-engine-gate.mjs` forbids new demos importing it (twin guard) | n/a |
| `apps/web/vendor/rapier3d/` (3,840,383 B) | third-party Rapier bundle, `build-vendor.mjs` | pinned by `git ls-files`; not generated from engine source | n/a |
| `apps/web/data/m2-bake.json` (1,134 B) | `scripts/gen-m2-bake.mjs` | `ci.yml` check lane: `node scripts/gen-m2-bake.mjs --check` (added in deletion slice 3) | append newline → `--check` exit 1; restore → exit 0, `git diff` empty |

## Bundle-size audit (bytes, `main`)

Largest shipped contributors, `apps/web/` (excluding `vendor/`):

| Artifact | Bytes |
| --- | --- |
| `vendor/rapier3d/` (third-party) | 3,840,383 |
| `engine.js` (generated) | 181,512 |
| `physics.js` (generated) | 61,299 |
| `m4-demo.html` | 59,044 |
| `m5-demo.html` | 45,624 |
| `python-bridge.html` | 35,615 |
| `shared.js` | 13,779 |
| hand-authored total excl. `vendor/` | 489,084 |

The Rapier vendor bundle is 88% of shipped bytes and is third-party, not
engine code — no engine-side saving exists there. `engine.js` is the only
large engine-owned artifact; its size is dominated by `submission.ts`
(3,071 lines), which #256 decomposes.

## Deletion list (ordered, separate PRs)

1. **physics.js sync gate** (this PR): CI step only, 0 LOC removed.
2. scene-helpers delegation: DONE — `multiply`/`perspective`/`translation`/
   `rotationX`/`rotationY`/`rotationZ`/`scale` delegate to math.ts,
   `sh2Basis`/`sampleSH2`/`fibonacci`/`fromHalfFloat` to probes.ts, SSAO
   constants + `ssaoKernel` to ssao.ts; facade exports unchanged (914 ->
   830 lines). Parity tests untouched — they now compare delegation
   against the typed originals. Build concatenates math/probes/ssao
   before scene-helpers and renames typed originals to avoid duplicate
   `export` declarations.
3. `shared.js` retirement: DONE — no demo imports it (`demo-engine-gate`
   forbids it); file, build-docs sibling rule, and workflow triggers
   removed in #365 item 7.
4. `m2-bake.json` `--check` mode: DONE — generator gained `--check`
   (byte compare, exit 1 on drift) + `ci.yml` check-lane step; verified
   clean exit 0 / mutated exit 1 / restored exit 0, regen diff empty.

## Parity / negative list

- No silent public-API break: demo imports of `engine.js` names are the
  contract; any rename is called out in the slice PR.
- Parity tests from #246 move/retarget — never deleted to make a twin
  deletable.
- `vision-check` deletion and coverage thresholds remain Brady waiver
  items — not done here.
- No golden/threshold changes; no bundle "savings" by dropping a lane,
  demo, or feature.

## Verification (this slice)

- `node scripts/build-physics-web.mjs --check` → exit 0 (in sync).
- Mutation: append `// mutation probe` → exit 1; restore → exit 0,
  `git diff -- apps/web/physics.js` empty.
- `pnpm --filter @candela/engine test` — see PR body.
- `node scripts/build-engine-web.mjs --check` on clean main → exit 0.
