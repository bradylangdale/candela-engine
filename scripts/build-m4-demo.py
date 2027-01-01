#!/usr/bin/env python3
"""Generate apps/web/m4-demo.html (#179 M4 demo gate).

The page's worker twin embeds CANDELA_PYTHON_PRELUDE verbatim from
packages/python-bridge/src/worker-source.ts (JSON-escaped), so the
demo can never drift from the bridge prelude the tests prove.
Regenerate with:  python3 scripts/build-m4-demo.py
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ws = (ROOT / "packages/python-bridge/src/worker-source.ts").read_text()
start = ws.index("CANDELA_PYTHON_PRELUDE = `") + len("CANDELA_PYTHON_PRELUDE = `")
end = ws.index("\n`;", start)
prelude = ws[start:end]
bstart = ws.index("PHYSICS_BACKEND_JS = `") + len("PHYSICS_BACKEND_JS = `")
bend = ws.index("\n`;", bstart)
backend_js = ws[bstart:bend]

import json

html = f"""<!doctype html>
<!-- M4-4 (#179): M4 demo gate. Fetches examples/physics-sandbox.py and
     examples/light-playground.py from the repo root, loads both through
     the Pyodide worker (prelude embedded verbatim from
     packages/python-bridge/src/worker-source.ts), ticks physics, reads
     demo_report() back, then hot-reloads the physics example
     (clear-handlers + unique loadId) and proves the second version's
     handlers only. Contract: window.__candelaPython reports ok, worker
     loadMs + warm second-load ms, version, physics + light reports,
     reload ticks, tick overhead, and the error drain. Regenerate:
     python3 scripts/build-m4-demo.py -->
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Candela M4 — demo gate (#179)</title>
<style>body{{font:14px/1.5 system-ui;margin:2rem;background:#0d1117;color:#e6edf3;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}}pre{{background:#161b22;padding:1rem;border-radius:8px;white-space:pre-wrap;word-break:break-word}}canvas{{border:1px solid #30363d;background:#111}}</style></head>
<body>
<h1>Candela M4 — demo gate</h1>
<p>Physics sandbox + light playground, both driven from Python through the <code>candela</code> API (Pyodide v0.27.4 worker). Bodies drawn from physics readback below.</p>
<canvas id="scene" width="480" height="270"></canvas>
<pre id="out">running…</pre>
<script type="module">
import {{ createEngineRenderer, cubeGeometry, groundGeometry, multiply, perspective, lookAt, translation, scale, modelMatrixQuat }} from './engine.js';
const out = document.querySelector('#out');
const log = (...a) => {{ out.textContent += '\\n' + a.join(' '); }};
const CDN = 'https://cdn.jsdelivr.net/pyodide/v0.27.4/full';
const PRELUDE = {json.dumps(prelude)};
const PHYSICS_URL = new URL('./physics.js', location.href).href;

const workerSrc = `
const CDN = {json.dumps('https://cdn.jsdelivr.net/pyodide/v0.27.4/full')};
// Double-escaped: the outer template literal un-escapes once, leaving a
// JSON string literal the worker can parse.
const PRELUDE = {json.dumps(prelude).replace(chr(92), chr(92) + chr(92))};
const PHYSICS_URL = ${{JSON.stringify(PHYSICS_URL)}};
{backend_js}
const t0 = performance.now();
let py = null, loadMs = null, version = null;
const loadedIds = new Set();
function reportState() {{
  const objects = JSON.parse(py.runPython("import json; json.dumps(candela.scene.state())"));
  const physics = JSON.parse(py.runPython("import json; json.dumps(candela.physics.state())"));
  const light = JSON.parse(py.runPython("import json; json.dumps(candela.light.state())"));
  return {{ objects, physics, light }};
}}
async function init() {{
  const {{ loadPyodide }} = await import(CDN + '/pyodide.mjs');
  py = await loadPyodide({{ indexURL: CDN }});
  loadMs = Math.round(performance.now() - t0);
  version = py.versionString || py.version || '0.27.4';
  const physics = await import(PHYSICS_URL);
  py.globals.set('_candela_physics_backend', createPhysicsBackend(physics.PhysicsWorld));
  py.runPython(PRELUDE);
  ready = true;
  for (const e of queue) void handle(e);
  queue.length = 0;
}}
init().catch(e => postMessage({{ id: 0, ok: false, loadMs: Math.round(performance.now() - t0), error: String(e && e.message || e) }}));
let ready = false;
const queue = [];
onmessage = (e) => {{ if (!ready) {{ queue.push(e); return; }} void handle(e); }};
async function handle(e) {{
  const {{ id, kind, source, loadId }} = e.data || {{}};
  if (!py) {{ postMessage({{ id, ok: false, error: 'pyodide not ready' }}); return; }}
  try {{
    if (kind === 'ping') {{ postMessage({{ id, ok: true, loadMs, version }}); return; }}
    if (kind === 'load') {{
      if (loadId && loadedIds.has(loadId)) {{ postMessage({{ id, ok: true, loadHookCount: 1, skipped: true }}); return; }}
      await py.runPythonAsync(source);
      if (loadId) loadedIds.add(loadId);
      const s = reportState();
      postMessage({{ id, ok: true, loadHookCount: 1, state: s.objects, physics: s.physics, light: s.light }});
      return;
    }}
    if (kind === 'run') {{
      const value = await py.runPythonAsync(source);
      const s = reportState();
      postMessage({{ id, ok: true, result: value === undefined ? null : String(value), state: s.objects, physics: s.physics, light: s.light }});
      return;
    }}
    if (kind === 'tick') {{
      const raw = await py.runPythonAsync("import json; json.dumps(candela._tick(" + JSON.stringify(Number(e.data.dt) || 1/60) + "))");
      const tick = JSON.parse(String(raw));
      const s = reportState();
      postMessage({{ id, ok: true, tickCount: tick.tickCount, overheadMs: tick.overheadMs, physics: s.physics, light: s.light }});
      return;
    }}
    if (kind === 'event') {{
      const payloadPy = e.data.payload === null || e.data.payload === undefined ? 'None' : JSON.stringify(e.data.payload);
      const raw = await py.runPythonAsync("import json; json.dumps({{ 'handlerCount': candela.input.emit(" + JSON.stringify(e.data.name) + ", " + payloadPy + ")}})");
      postMessage({{ id, ok: true, handlerCount: JSON.parse(String(raw)).handlerCount }});
      return;
    }}
    if (kind === 'clear-handlers') {{ await py.runPythonAsync('candela._clear_handlers()'); postMessage({{ id, ok: true }}); return; }}
    postMessage({{ id, ok: false, error: 'unknown kind: ' + kind }});
  }} catch (err) {{ postMessage({{ id, ok: false, error: String(err && err.message || err) }}); }}
}}
`;

const worker = new Worker(URL.createObjectURL(new Blob([workerSrc], {{ type: 'text/javascript' }})));
const nextId = (() => {{ let n = 1; return () => n++; }})();
const pending = new Map();
const errors = [];
worker.onmessage = (e) => {{ const p = pending.get(e.data.id); if (p) {{ pending.delete(e.data.id); p(e.data); }} }};
worker.onerror = (e) => {{ errors.push(e.message || 'worker error'); for (const p of pending.values()) p({{ ok: false, error: e.message || 'worker error' }}); pending.clear(); }};
const send = (msg) => new Promise((resolve) => {{ const id = nextId(); pending.set(id, resolve); worker.postMessage({{ ...msg, id }}); }});

const fetchText = async (url) => {{ const r = await fetch(url); if (!r.ok) throw new Error(`fetch ${{url}}: HTTP ${{r.status}}`); return r.text(); }};
const failEarly = (e) => {{ const msg = String(e && e.message || e); log('FAILED: ' + msg); window.__candelaPython = {{ ok: false, error: msg }}; window.__candela = {{ ok: false, frame: 0, drawCalls: 0, fps: 0, lane: 'none', error: msg, python: window.__candelaPython }}; log('done'); }};
let physicsSrc, lightSrc;
try {{
  physicsSrc = await fetchText('physics-sandbox.py');
  lightSrc = await fetchText('light-playground.py');
}} catch (e) {{ failEarly(e); throw e; }}
const ping = await send({{ kind: 'ping' }});
if (!ping.ok) {{ failEarly(new Error('ping failed: ' + ping.error)); throw new Error('ping failed: ' + ping.error); }}

// Physics leg: load, tick 90 frames (spheres need ~46+ ticks to
// fall to the floor under real AABB contact), read the report back.
const physLoad = await send({{ kind: 'load', source: physicsSrc, loadId: 'm4-physics-v1' }});
let tickOverheadMs = null, tickCount = 0, lastTickPhysics = null;
for (let i = 0; i < 90; i++) {{
  const t = await send({{ kind: 'tick' }});
  if (!t.ok) {{ errors.push('tick: ' + t.error); break; }}
  tickCount = t.tickCount; tickOverheadMs = t.overheadMs;
  if (Array.isArray(t.physics)) lastTickPhysics = t.physics;
}}
const physReportRes = await send({{ kind: 'run', source: "import json; json.dumps(demo_report())" }});
let physicsReport = null; try {{ physicsReport = JSON.parse(physReportRes.result); }} catch {{}}
const spawnEvent = await send({{ kind: 'event', name: 'spawn', payload: null }});

// Light leg: warm second load, tick 10, toggle, read back.
const warmStart = performance.now();
const lightLoad = await send({{ kind: 'load', source: lightSrc, loadId: 'm4-light-v1' }});
const warmLoadMs = Math.round(performance.now() - warmStart);
for (let i = 0; i < 10; i++) await send({{ kind: 'tick' }});
await send({{ kind: 'event', name: 'toggle', payload: null }});
const lightReportRes = await send({{ kind: 'run', source: "import json; json.dumps(demo_report())" }});
let lightReport = null; try {{ lightReport = JSON.parse(lightReportRes.result); }} catch {{}}

// Error leg: a bad script surfaces as a bridge error; worker keeps answering.
const errCase = await send({{ kind: 'run', source: "raise ValueError('gate boom')" }});
const afterErr = await send({{ kind: 'ping' }});

// Hot-reload leg (#178): clear handlers, load physics v2 under a unique
// loadId, tick 5 — only the second version's handlers may fire.
const cleared = await send({{ kind: 'clear-handlers' }});
const physLoad2 = await send({{ kind: 'load', source: physicsSrc, loadId: 'm4-physics-v2' }});
for (let i = 0; i < 5; i++) await send({{ kind: 'tick' }});
const reloadReportRes = await send({{ kind: 'run', source: "import json; json.dumps(demo_report())" }});
let reloadReport = null; try {{ reloadReport = JSON.parse(reloadReportRes.result); }} catch {{}}
const reloadSpawn = await send({{ kind: 'event', name: 'spawn', payload: null }});

const report = {{
  ok: ping.ok && physLoad.ok && lightLoad.ok && physicsReport !== null && lightReport !== null &&
    physicsReport.body_count >= 4 && physicsReport.collisions > 0 && physicsReport.forces > 0 &&
    physicsReport.ticks >= 30 && spawnEvent.handlerCount === 1 &&
    lightReport.ticks >= 10 && lightReport.toggles >= 1 &&
    cleared.ok && physLoad2.ok && reloadReport !== null && reloadReport.ticks === 5 &&
    reloadSpawn.handlerCount === 1 && !errCase.ok && afterErr.ok,
  loadMs: ping.loadMs ?? null,
  warmLoadMs,
  version: ping.version ?? null,
  physics: physicsReport,
  light: lightReport,
  reload: reloadReport,
  reloadSpawnHandlerCount: reloadSpawn.handlerCount ?? null,
  tickCount, tickOverheadMs,
  errorCase: errCase.error ?? null,
  errors,
  physicsBodies: lastTickPhysics ?? physLoad.physics ?? null,
}};

// Render through the engine submission layer (#204): physics bodies as
// lit boxes, light from the Python light readback. Lane selection,
// pipelines and readback are the engine's job; drawCalls/fps measured.
const bodiesForDraw = (physicsReport?.bodies ?? lastTickPhysics ?? physLoad.physics ?? []);
const lightState = lightReport?.light ?? {{}};
let lane = 'none', drawCalls = 0, fps = 0, canvasNonBgPixels = null;
let gpuInfo = null, gpuErrors = [];
const canvas = document.querySelector('#scene');
try {{
  const renderer = await createEngineRenderer(canvas, {{ deferPresentUntilSample: new URLSearchParams(location.search).has('sample') }});
  lane = renderer.backend;
  const eye = [4.5, 3.2, 6.5];
  const vp = multiply(perspective(Math.PI / 3, canvas.width / canvas.height, 0.1, 100),
    lookAt(eye, [0, 0.4, 0], [0, 1, 0]));
  const lc = Array.isArray(lightState.color) ? lightState.color : [1, 0.8, 0.6];
  const lp = Array.isArray(lightState.position) ? lightState.position : [-2, 3, 1];
  const meshes = [{{ geometry: groundGeometry() }}];
  for (const b of bodiesForDraw) {{
    const size = Array.isArray(b.size) ? b.size : [0.5, 0.5, 0.5];
    const pos = b.position ?? [0, 0, 0];
    meshes.push({{ geometry: cubeGeometry(0.5),
      model: modelMatrixQuat([pos[0], pos[1], pos[2] ?? 0],
        b.rotation ?? [0, 0, 0, 1],
        [size[0] ?? 0.5, size[1] ?? size[0] ?? 0.5, size[2] ?? size[0] ?? 0.5]),
      color: b.fixed ? [0.35, 0.4, 0.45] : [0.9, 0.75, 0.55] }});
  }}
  const scene = {{ meshes, viewProj: vp, cameraPosition: eye,
    clearColor: [0.066, 0.066, 0.066, 1],
    light: {{ position: lp, color: lc, intensity: 1.2 + (lightState.intensity ?? 1) }} }};
  const frames = 12;
  const t0 = performance.now();
  await new Promise((resolve) => {{ let n = 0; const step = () => {{
    drawCalls += renderer.render(scene).drawCalls;
    if (++n >= frames) resolve(); else requestAnimationFrame(step);
  }}; requestAnimationFrame(step); }});
  fps = Math.round(frames / ((performance.now() - t0) / 1000));
  const sample = await renderer.sample();
  canvasNonBgPixels = 0;
  for (let i = 0; i < sample.px.length; i += 4)
    if (sample.px[i] > 20 || sample.px[i + 1] > 20 || sample.px[i + 2] > 20) canvasNonBgPixels++;
  if (renderer.error()) gpuErrors.push(renderer.error());
  gpuInfo = {{ backend: lane, format: renderer.format ?? null }};
}} catch (e) {{
  gpuErrors.push('render setup: ' + String(e && e.message || e));
  lane = 'none';
}}
report.lane = lane; report.drawCalls = drawCalls; report.fps = fps;
report.gpu = gpuInfo; report.gpuErrors = gpuErrors; report.canvasNonBgPixels = canvasNonBgPixels;
window.__candelaPython = report;
window.__candela = {{ ok: report.ok, frame: 1, drawCalls, fps, lane, error: report.error ?? null, python: report }};
log('m4 gate:', report.ok ? `ok — physics ticks=${{physicsReport?.ticks}} collisions=${{physicsReport?.collisions}} light=${{JSON.stringify(lightReport?.light)}} reloadTicks=${{reloadReport?.ticks}} warmLoad=${{warmLoadMs}}ms` : 'FAILED');
log('PYTHON_JSON: ' + JSON.stringify(report));
log('done');
worker.terminate();
</script>
</body></html>
"""
out = ROOT / "apps/web/m4-demo.html"
if "--check" in sys.argv:
    current = out.read_text().replace("\r\n", "\n")
    if current != html.replace("\r\n", "\n"):
        print(f"build-m4-demo: {out.relative_to(ROOT)} is out of sync — run python3 scripts/build-m4-demo.py")
        raise SystemExit(1)
    print(f"build-m4-demo: {out.relative_to(ROOT)} in sync")
else:
    out.write_text(html)
    print(f"wrote {out} ({len(html)} bytes, prelude {len(prelude)} chars)")
