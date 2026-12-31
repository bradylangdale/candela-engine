# Editor mockups — #322

Starter-code mockups for the Candela editor epic (#322, base branch `m7-dev`).
Brady-approved direction: **A · poster+terminal** (4-pane: scene tree, viewport,
inspector, Python pane + console). B and C are kept as alternates.

- `a-poster-terminal.html` — approved layout. Phone pass ≤720px: sticky
  viewport + Scene/Inspector/Script/Console tab bar, compact 36px toggle row.
- `b-viewport-first.html` — viewport-first, floating inspector, bottom drawer.
- `c-gi-lab.html` — GI/probe-first, 384-cell probe-grid strip, before/after.
- `index.html` — link index.

All three use homepage tokens verbatim from `apps/docs/src/styles/starlight.css`
and real HeroCornell probe data (dims 8×6×8 = 384, spacing 0.5, bounces 3,
samples 160, probes/frame 192, light `[0, 2.4, 0.6]`). MOCK counters only —
no editor-local renderer, no fictional chrome.
