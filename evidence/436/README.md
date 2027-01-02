# #436 exposure A/B evidence (committed)

Hallway capture, WebGL2, GI+CSM+GTAO+cluster on, same camera/asset; only
lighting-budget constants + scene.exposure change. Stats in
hallway-stats.json (962x642 luminance):

| leg | mean | median | p95 | blown>240 % | black<16 % |
|---|---|---|---|---|---|
| before (giIntensity 1.5, no exposure) | 138.9 | 147.3 | 208.3 | 0.09 | 1.57 |
| after (exposure 1.25, giIntensity 1.0, sky dimmed, GTAO x0.6) | 101.7 | 103.0 | 164.3 | 0.0 | 1.65 |
| negative control (exposure 0.625 = half) | 64.8 | 63.3 | 117.0 | 0.0 | 2.98 |

Negative control proves exposure is live pre-ACES both lanes: halving it
drops mean 101.7 -> 64.8. Default exposure 1 is exact no-op (unit test).
Before/after/diff collage: hallway-before-after.png (PR body; binary not
connector-pushable, stats above are the committed record).

— Muse
