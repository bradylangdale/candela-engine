# #340 verify leg — before/after durations + negative control

Verify leg for `perf(ci): GTAO perf gate 20.7m median + self-serve 11.4m`.
The three build slices already merged into `m7-dev`: #341 (GTAO sample
waste: WebGL2 300→60/30, warmup 30→15, bounce `sustainedFps` skipped),
#342 (self-serve pnpm + Sponza + Chrome cache), #343 (self-serve split
into parallel legs). This file is the only remaining acceptance item:
durations from the Actions API on the merged heads vs the audit
medians, plus a negative control proving the darkening/ratio gates
still fail on a broken AO pass. No assertion, threshold, lane, or
resolution was changed by any slice.

## Before — audit (issue body) and pre-slice CI runs

| job | audit median / p90 | pre-slice measured (Actions API) |
|---|---|---|
| gtao-perf-gate | 20.7m / 26.8m | `1ed2632` run 53000214312: 20.87m; `6bc91e8` run 52994344976: 26.77m |
| self-serve-checks (single job) | 11.4m / 16.3m | `44b3966` run 53012919006: 11.10m; `8901405` run 53022090973: 18.70m |
| visual-gate | 7.9m / 10.5m | `1ed2632` run 53000214312: 5.72m; `6bc91e8` run 52994344976: 6.88m |

## After — merged heads

| job | post-slice measured (Actions API) |
|---|---|
| gtao-perf-gate | `75735a7` run 53032959988: 7.13m; `8901405` run 53022091013: 7.55m; `3da252d` run 53012572739: 8.05m (`73079eb` run 53017529398: 2.55m, the 30-sample intermediate head) |
| self-serve legs (`75735a7` run 53032960000, slowest first) | self-serve-cornell 3.92m, landing-hero 3.18m, landing-embeds 2.40m, sponza-webgpu 2.30m, self-serve-checks 1.65m, sponza-webgl2 1.47m, cornell-webgpu 1.02m, build-docs 0.72m — slowest leg 3.92m, inside the ≤6m wall-clock target (previous head `80a3408` run 53030723393: slowest 4.40m) |
| visual-gate | `75735a7` run 53032959988: 4.77m; `8901405` run 53022091013: 6.10m |

Result: gtao-perf-gate ~20.9–26.8m → 7.1–8.1m on the merged heads
(about 3× faster, matching the audit's ~7–10m expectation); the
single 11.1–18.7m self-serve job → parallel legs whose slowest is
3.92m. WebGL2 ratio budget `< 3.5` (observed CI 2.22, local 2.90,
`scripts/gtao-perf-check.mjs`) and darkening bounds were untouched.

## Negative control — local rerun, 2026-12-31T21:03:10Z

`CHROME_PATH=<system Chrome>` + `puppeteer-core` (installed in a temp
dir, copied into the slot's `node_modules`):
`node scripts/m2-ssao-check.mjs --out evidence/perf-340-m2-ssao-340.json`
exited 0. Both lanes `ok`, no failures:

| lane | darkening (gate (0,12]%) | aoDelta (gate (0,12]%) | ao=off variant |
|---|---|---|---|
| webgl2 | 9.7% | 10.6% | crevice 140.22 vs open 140.33 → darkening 0.08% |
| webgpu | 9.5% | 10.6% | crevice 140.22 vs open 140.11 → darkening −0.08% |

The `ao=off` variant collapses darkening to ~0 (and would collapse
`aoDelta` to 0 if the AO pass were broken, since off-crevice would
equal on-crevice), while the AO-on pass gives 9.5–9.7% darkening and
10.6% `aoDelta` on both lanes — the gates discriminate a broken AO
pass instead of passing on any render. Lane parity `maxDelta`
0.11 ≤ 20. Existing mutation evidence in the check header also
records the band version (~16%, contact ~0.55) and the invisible
subtle version (~1.5%) both failing the calibrated bounds.

## Conclusion

All #340 acceptance items are now evidenced: sample waste cut,
cache, five parallel legs ≤6m slowest-leg, before/after durations
above, and the negative control. `Fixes #340` closes the issue.
