# submission.ts decomposition plan (#256)

`packages/engine/src/submission.ts` (2,661 lines on `main` at plan time) is
the engine's centre of gravity: types, both lane renderers (WebGL2 +
WebGPU), the shared shader strings, uniform packing, and the
`createEngineRenderer` factory in one file. It is also transpiled verbatim
(by `scripts/build-engine-web.mjs`, types stripped, no bundler) into
`apps/web/engine.js`, which static demos import directly. Any extraction
must therefore keep that single-file build working — see "Generated
artifact" below. The packing test suite from #244 S4 (`submission.test.ts`,
22 tests) is the safety net that makes each slice independently
reviewable: offsets, defaults, and mode mapping are pinned before any
code moves.

## Current shape (what is in the file)

| Region | Approx. lines | Responsibility |
|---|---|---|
| Types / interfaces | 24–263 | `SubmissionScene`, `SubmissionMesh`, `SubmissionMaterial`, `SubmissionLight`, `SubmissionGI`, `SubmissionPBR`, `SubmissionCSM`, `SubmissionSSAO`, `EngineRenderer` |
| Shader strings | was 277–743 in `submission.ts`; extracted to `submission-shaders.ts` by slice 2 | `WGSL`, `AO_WGSL`, `GLSL_VERT`, `GLSL_FRAG` (one shared shading-mode switch per lane) |
| Uniform packing | 751–833 (was) | `SUBMISSION_UNIFORM_FLOATS`, `packSubmissionUniforms`, `packCSMUniforms`, `packPBRUniforms`, `modeOf`, `IDENTITY` |
| WebGL2 lane | 835–1209 | `WebGL2Renderer`: buffers, texture caches, shadow maps, SSAO pass, submission |
| WebGPU lane | 1210–1910 | `WebGPURenderer`: pipelines, bind groups, shadow/probe textures, submission |
| Factory / helpers | 1911–2661 | `createEngineRenderer`, `probeWebGPU`, `webgpuShadowProof`, matrix helpers, `boxPositions` |

## Proposed module map

Dependency direction is strictly one-way: leaf modules import only from
`submission.ts` types (type-only) or from each other at lower levels;
`submission.ts` imports leaf modules and re-exports their public surface
so `index.ts` / `apps/web/engine.js` consumers see no change.

| New module | Contents | Depends on |
|---|---|---|
| `submission-uniforms.ts` | **Slice 1 (done, this PR):** `SUBMISSION_UNIFORM_FLOATS`, `packSubmissionUniforms`, `packCSMUniforms`, `packPBRUniforms`, `modeOf` (private), `IDENTITY` | `submission.ts` types only (`import type`) |
| `submission-shaders.ts` | **Slice 2 (done):** `WGSL`, `AO_WGSL`, `GLSL_VERT`, `GLSL_FRAG` (pure string constants) | nothing |
| `submission-webgl2.ts` | `WebGL2Renderer` | `submission.ts` types, `submission-uniforms.ts`, `submission-shaders.ts`, `gi.ts` |
| `submission-webgpu.ts` | `WebGPURenderer` | `submission.ts` types, `submission-uniforms.ts`, `submission-shaders.ts`, `gi.ts` |
| `submission.ts` (remains) | Public types, `EngineRenderer` interface, `createEngineRenderer`, `probeWebGPU`, `webgpuShadowProof`, matrix helpers, `boxPositions` | all of the above (re-export) |

What stays in `submission.ts` is orchestration and the public contract:
the factory that picks a lane, the shared scene/mesh types every demo
uses, and the probe helpers. What extracts is anything with a single
coherent reason to change: packing (layout arithmetic), shader text
(one string per lane), or one lane's resource management.

## Public API surface — before / after

Unchanged by design. Before: `packSubmissionUniforms`, `packCSMUniforms`,
`packPBRUniforms`, `SUBMISSION_UNIFORM_FLOATS` (and `createEngineRenderer`,
`probeWebGPU`, `webgpuShadowProof`, all types) exported from
`submission.ts` and re-exported by `index.ts`. After slice 1: the four
packing exports live in `submission-uniforms.ts`; `submission.ts` imports
them for internal use and re-exports them, so `index.ts` and every
existing import (`from "./submission"`, `from "@candela/engine"`) resolves
identically. Later slices follow the same rule: move, never copy, and
re-export from `submission.ts` until a slice explicitly retires an export
with a PR waiver.

## Generated `engine.js` implications

`scripts/build-engine-web.mjs` concatenates transpiled sources in order.
Slice 1 adds `submission-uniforms.ts` immediately before `submission.ts`
in `SOURCES` and strips the `submission.ts` import/re-export statements
from the concatenated output, keeping `apps/web/engine.js` import-free
and byte-stable in structure (one `// ---- … ----` banner per source).
Every later slice follows the same pattern: leaf modules first, then
`submission.ts`, with the build script stripping module statements that
reference already-concatenated files. `build-engine-web.mjs --check`
remains the gate; a slice that breaks it is not done. The header comment
in the script and the generated banner must name every source.

## Ordered slice list

1. **Uniform packing / layout constants** — boundary-neutral. No lane
   code, no shader text, no factory behaviour moves. Pure function
   extraction; the #244 S4 packing tests pin every offset.
2. **Shader strings** — boundary-neutral. Four string constants; lane
   renderers keep calling them by name. Done: extracted verbatim into
   `submission-shaders.ts` (byte-identical, `export const`); build script
   concatenates it before `submission.ts` and strips the import.
3. **WebGL2 lane** (`WebGL2Renderer`) — behaviour-preserving move;
   resource caches and submission move together. Done: extracted
   verbatim into `submission-webgl2.ts` (submission.ts 3,125 -> 2,322
   lines); shared `shadowPlan`/`packPointShadowUniforms` stay in
   `submission.ts` and are imported by the lane module.
4. **WebGPU lane** (`WebGPURenderer`) — behaviour-preserving move.
   Done: extracted verbatim into `submission-webgpu.ts` (submission.ts
   2,322 -> 1,190 lines); shared `shadowPlan` /
   `packPointShadowUniforms` / `FALLBACK_TEX_KEY` stay in
   `submission.ts` and are imported by the lane module.
5. **Factory / probes cleanup** — only after 1–4, if anything remains
   that is not already the public contract.

## Phase 4 ADR dependencies

ADR-009 (Phase 4, virtualized geometry + radiance-cache GI) is still
Proposed; its module boundaries for GI/compute are not final. Slices
1 and 2 are boundary-neutral with respect to that ADR: neither touches
GI probe resource management, compute passes, or geometry layout, so
they do not pre-empt it. Slices 3–4 must be re-checked against the
final ADR before landing: WebGPU lane extraction in particular should
keep GI/compute resource handling behind a named sub-interface so a
radiance-cache compute pass can slot in without reopening the lane
class. Slice 5 is explicitly ADR-gated. No slice in this plan invents a
GI/compute boundary.

## Verification per slice

- `packages/engine`: `vitest run` (all 272 tests at slice 1) and
  `tsc --noEmit` clean.
- `node scripts/build-engine-web.mjs` + `--check` in sync, and
  `grep` the generated `engine.js` for stray `import`/`export … from`
  statements.
- `git diff -- <moved path>` shows move-not-copy: the old location
  loses the code, the new module gains it, behaviour text identical.
- CI green at the final head before calling it done; demos unchanged.
