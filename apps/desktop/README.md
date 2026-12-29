# @candela/desktop — Tauri shell

Windows-first Tauri v2 shell wrapping the one `apps/web` build unchanged
(ADR-006). The window loads `demo.html` from the staged `frontendDist`
tree (`../dist`), which also carries the sibling assets the pages fetch
(`suzanne.gltf`/`Suzanne.bin`, `physics-sandbox.py`,
`light-playground.py`).

## Run / build

```sh
pnpm install --frozen-lockfile   # from the repo root
pnpm --filter @candela/desktop dev     # stage dist, then tauri dev
pnpm --filter @candela/desktop build   # stage dist, then tauri build (NSIS)
```

No manual stage step: both scripts run
`node ../../scripts/stage-tauri-dist.mjs` first, and
`beforeDevCommand`/`beforeBuildCommand` in `src-tauri/tauri.conf.json`
stage again (idempotent — it wipes and recopies), so the bundled dist
is always staged from the current `apps/web`, never stale. To stage
by hand (e.g. to inspect the exact tree the shell loads):

```sh
node scripts/stage-tauri-dist.mjs
```

CI proves the shell via `.github/workflows/tauri.yml` (`tauri` gate:
`pnpm --filter @candela/desktop build` + `scripts/tauri-check.mjs`
headless proof on the staged tree).
