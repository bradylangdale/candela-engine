#!/usr/bin/env python3
"""Generate apps/web/m5-demo.html (#202 M5 dynamic-lighting demo).

Same pattern as scripts/build-m4-demo.py: the page's worker twin
embeds CANDELA_PYTHON_PRELUDE verbatim from
packages/python-bridge/src/worker-source.ts (JSON-escaped), so the
demo can never drift from the bridge prelude the tests prove. The
editor's default script is examples/m5-dynamic-lighting.py,
embedded verbatim into the textarea.
Regenerate with:  python3 scripts/build-m5-demo.py
"""
import html
import json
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
default_script = (ROOT / "examples/m5-dynamic-lighting.py").read_text()

TEMPLATE = r"""<!doctype html>
<!-- M5 demo (#202): dynamic lighting + editable Python + physics.
     Rendered
     by the engine submission layer (#204) — no lane code on this
     page; createEngineRenderer picks WebGPU/WebGL2 (?api= forces
     a lane, default WebGL2 like the other migrated demos). Scene
     (ground + boxes) lit by
     a point light driven from Python through candela.light; the
     script in the editor runs in the Pyodide v0.27.4 worker
     (prelude embedded verbatim from
     packages/python-bridge/src/worker-source.ts, default script
     verbatim from examples/m5-dynamic-lighting.py). Run/Re-run
     clears the previous run's handlers + spawned objects and
     resets the light before executing. The default script drops
     a physics box (candela.physics.add_body) onto a fixed floor
     body; dynamic bodies are drawn at their body positions.
     Contract: window.__candelaM5
     (+ window.__candela, M5_JSON line in #out) reports ok, lane,
     boxCount, physics fall/settle proof, light state +
     lightMoved animation proof, the
     deliberate error case, runCount and lastError; published only
     after the default run + animation proof so headless gates
     never read a half-booted page. Pyodide loads from the jsDelivr
     CDN, so first load needs network (not in the PWA offline
     shell precache). Regenerate: python3 scripts/build-m5-demo.py -->
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Candela M5 — dynamic lighting + Python (#202)</title>
<style>
body{font:14px/1.5 system-ui;margin:0;background:#0d1117;color:#e6edf3}
main{max-width:960px;margin:0 auto;padding:1rem}
#scene{width:100%;height:auto;display:block;background:#0a0e14;border:1px solid #30363d;border-radius:8px;touch-action:none}
.controls{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:.75rem 0}
button{font:600 15px system-ui;padding:.7rem 1.2rem;border-radius:8px;border:1px solid #30363d;background:#1f6feb;color:#fff;cursor:pointer;min-height:44px}
button.secondary{background:#21262d;color:#e6edf3}
button:disabled{opacity:.55;cursor:wait}
#status{font-weight:600}
#script{width:100%;box-sizing:border-box;min-height:15rem;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:8px;padding:.75rem}
pre{background:#161b22;padding:1rem;border-radius:8px;white-space:pre-wrap;word-break:break-word}
#pyout{border-left:3px solid #1f6feb}
#pyout.error{border-left-color:#f85149}
</style></head>
<body>
<main>
<h1>Candela M5 — dynamic lighting + editable Python</h1>
<p>The box drops under real physics and the light orbiting it is driven
from the Python script below (<code>candela.physics.add_body</code> +
<code>candela.light</code> in an <code>candela.animate</code> handler, Pyodide
worker). Edit the script — change the drop height, add more physics
boxes, change the light — then hit <strong>Run / Re-run</strong>.
Re-running clears the previous run's bodies, boxes and handlers first,
so the box drops again. Drag the scene to orbit.</p>
<canvas id="scene" width="960" height="540"></canvas>
<div class="controls">
<button id="run" type="button">Run / Re-run</button>
<button id="reset-script" class="secondary" type="button">Reset script</button>
<span id="status" role="status">loading Python…</span>
</div>
<label for="script"><strong>Python script</strong> (Ctrl/Cmd+Enter runs it)</label>
<textarea id="script" rows="16" spellcheck="false" autocapitalize="off" autocomplete="off">__DEFAULT_SCRIPT_HTML__</textarea>
<pre id="pyout">Python output will appear here.</pre>
<pre id="out">running…</pre>
</main>
<script type="module">
import { createEngineRenderer, lookAt, perspective, multiply, cubeGeometry, groundGeometry } from './engine.js';

const out = document.querySelector('#out');
const log = (...a) => { out.textContent += '\n' + a.join(' '); };
const statusEl = document.querySelector('#status');
const pyoutEl = document.querySelector('#pyout');
const scriptEl = document.querySelector('#script');
const runBtn = document.querySelector('#run');
const resetBtn = document.querySelector('#reset-script');
const defaultScript = scriptEl.value;
const CDN = 'https://cdn.jsdelivr.net/pyodide/v0.27.4/full';
const PRELUDE = __PRELUDE_JSON__;
const PHYSICS_URL = new URL('./physics.js', location.href).href;
const BACKEND_JS = __BACKEND_JSON__;

// --- Pyodide worker (twin of the bridge worker; state + light ride
// every reply so the render loop always draws the latest Python
// scene, and print() output is captured per run) ---
const workerSrc = `
const CDN = ${JSON.stringify(CDN)};
const PRELUDE = ${JSON.stringify(PRELUDE)};
const PHYSICS_URL = ${JSON.stringify(PHYSICS_URL)};
${BACKEND_JS}
const t0 = performance.now();
let py = null, loadMs = null, version = null;
const loadedIds = new Set();
let stdoutBuf = [];
function reportState() {
  const objects = JSON.parse(py.runPython("import json; json.dumps(candela.scene.state())"));
  const bodies = JSON.parse(py.runPython("import json; json.dumps(candela.physics.state())"));
  const light = JSON.parse(py.runPython("import json; json.dumps(candela.light.state())"));
  return { objects, bodies, light };
}
async function init() {
  const { loadPyodide } = await import(CDN + '/pyodide.mjs');
  py = await loadPyodide({ indexURL: CDN });
  loadMs = Math.round(performance.now() - t0);
  version = py.versionString || py.version || '0.27.4';
  py.setStdout({ batched: (s) => stdoutBuf.push(s) });
  py.setStderr({ batched: (s) => stdoutBuf.push(s) });
  const physics = await import(PHYSICS_URL);
  py.globals.set('_candela_physics_backend', createPhysicsBackend(physics.PhysicsWorld));
  py.runPython(PRELUDE);
  ready = true;
  for (const e of queue) void handle(e);
  queue.length = 0;
}
init().catch(e => postMessage({ id: 0, ok: false, loadMs: Math.round(performance.now() - t0), error: String(e && e.message || e) }));
let ready = false;
const queue = [];
onmessage = (e) => { if (!ready) { queue.push(e); return; } void handle(e); };
async function handle(e) {
  const { id, kind, source, loadId } = e.data || {};
  if (!py) { postMessage({ id, ok: false, error: 'pyodide not ready' }); return; }
  try {
    if (kind === 'ping') { postMessage({ id, ok: true, loadMs, version }); return; }
    if (kind === 'load' || kind === 'run') {
      if (kind === 'load' && loadId && loadedIds.has(loadId)) {
        postMessage({ id, ok: true, loadHookCount: 1, skipped: true }); return;
      }
      stdoutBuf = [];
      const value = await py.runPythonAsync(source);
      if (kind === 'load' && loadId) loadedIds.add(loadId);
      const s = reportState();
      postMessage({ id, ok: true, loadHookCount: 1,
        result: value === undefined ? null : String(value),
        output: stdoutBuf.join('\\n'), state: s.objects, bodies: s.bodies, light: s.light });
      return;
    }
    if (kind === 'tick') {
      stdoutBuf = [];
      const raw = await py.runPythonAsync("import json; json.dumps(candela._tick(" + JSON.stringify(Number(e.data.dt) || 1/60) + "))");
      const tick = JSON.parse(String(raw));
      const s = reportState();
      postMessage({ id, ok: true, tickCount: tick.tickCount,
        overheadMs: tick.overheadMs, state: s.objects, bodies: s.bodies, light: s.light });
      return;
    }
    if (kind === 'clear-handlers') {
      await py.runPythonAsync('candela._clear_handlers()');
      postMessage({ id, ok: true }); return;
    }
    postMessage({ id, ok: false, error: 'unknown kind: ' + kind });
  } catch (err) {
    postMessage({ id, ok: false, output: stdoutBuf.join('\\n'),
      error: String(err && err.message || err) });
  }
}
`;
const worker = new Worker(URL.createObjectURL(new Blob([workerSrc], { type: 'text/javascript' })));
const nextId = (() => { let n = 1; return () => n++; })();
const pending = new Map();
worker.onmessage = (e) => { const p = pending.get(e.data.id); if (p) { pending.delete(e.data.id); p(e.data); } };
worker.onerror = (e) => { for (const p of pending.values()) p({ ok: false, error: e.message || 'worker error' }); pending.clear(); };
const send = (msg) => new Promise((resolve) => { const id = nextId(); pending.set(id, resolve); worker.postMessage({ ...msg, id }); });

// --- Scene state mirrored from Python ---
let objects = [];
let bodies = [];
let light = { intensity: 1.0, color: [1, 1, 1], position: [0, 2, 0] };
let tickCount = 0;
let runCount = 0;
let lastError = null;
let running = false;
let published = false;
let ticking = false;
const apiParam = new URLSearchParams(location.search).get('api');
let shadowsOn = new URLSearchParams(location.search).get('shadows') !== '0'; // #250
window.__candelaM5SetShadows = (on) => { shadowsOn = !!on; };
const api = apiParam === 'webgpu' ? 'webgpu' : 'webgl2';
const report = { ok: false, lane: api, boxCount: 0, boxes: [],
  bodies: [], bodyCount: 0,
  physics: { startY: null, restY: null, fell: false, settled: false, rotated: false, startEuler: null, settledEuler: null },
  light, lightMoved: false, errorCase: null, loadMs: null,
  version: null, runCount: 0, tickCount: 0, lastError: null,
  frame: 0, drawCalls: 0, error: null };
const dynamicBodies = () => bodies.filter((b) => !b.fixed);
function syncReport() {
  const dyn = dynamicBodies();
  report.boxCount = objects.length + dyn.length;
  report.boxes = [...objects, ...dyn];
  report.bodies = bodies;
  report.bodyCount = bodies.length;
  report.light = light;
  report.runCount = runCount;
  report.tickCount = tickCount;
  report.lastError = lastError;
  if (published) {
    window.__candelaM5 = report;
    window.__candela = { ok: report.ok, frame: report.frame,
      drawCalls: report.drawCalls, lane: report.lane,
      error: report.error, m5: report };
  }
}
function applyState(res) {
  if (Array.isArray(res.state)) objects = res.state;
  if (Array.isArray(res.bodies)) {
    bodies = res.bodies;
    // Physics proof for the current run: first dynamic body seen
    // high, then falling, then resting near its ground height.
    const dyn = dynamicBodies()[0];
    const ph = report.physics;
    if (dyn) {
      if (ph.startY === null) { ph.startY = dyn.position[1]; ph.startEuler = dyn.eulerDeg || null; }
      if (ph.startEuler && dyn.eulerDeg && dyn.eulerDeg.some((v, i) => Math.abs(v - ph.startEuler[i]) > 5)) ph.rotated = true;
      if (ph.startY - dyn.position[1] > 0.5) ph.fell = true;
      const halfY = dyn.kind === 'box' ? dyn.size[1] / 2
        : dyn.kind === 'capsule' ? dyn.size[0] + dyn.size[1] : dyn.size[0];
      ph.restY = dyn.position[1];
      ph.settled = ph.fell && Math.abs(dyn.position[1] - (-0.5 + halfY)) < 0.08
        && Math.abs(dyn.velocity[1]) < 0.1;
      if (ph.settled) ph.settledEuler = dyn.eulerDeg || null;
    }
  }
  if (res.light) light = res.light;
  syncReport();
}

// --- Engine renderer (#204): ground + boxes, point light from
// Python. Lane selection/pipelines/buffers are the engine's job. ---
const canvas = document.querySelector('#scene');
let renderer = null;
try {
  renderer = await createEngineRenderer(canvas, { api, deferPresentUntilSample: new URLSearchParams(location.search).has('sample') });
  report.lane = renderer.backend;
  window.__candelaSample = () => renderer.sample();
} catch (e) {
  const msg = String(e && e.message || e);
  report.error = msg; published = true; syncReport();
  statusEl.textContent = 'error: ' + msg;
  log('FAILED: ' + msg); log('M5_JSON: ' + JSON.stringify(report)); log('done');
  throw e;
}
const boxGeometry = cubeGeometry(0.5);
const ground = groundGeometry();

const identity = () => { const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; };
function modelMatrix(position, rotationDeg, scale) {
  let m = identity();
  m[12] = position[0]; m[13] = position[1]; m[14] = position[2];
  const axes = [
    (a) => { const r = identity(), c = Math.cos(a), s = Math.sin(a); r[5] = c; r[6] = s; r[9] = -s; r[10] = c; return r; },
    (a) => { const r = identity(), c = Math.cos(a), s = Math.sin(a); r[0] = c; r[2] = -s; r[8] = s; r[10] = c; return r; },
    (a) => { const r = identity(), c = Math.cos(a), s = Math.sin(a); r[0] = c; r[1] = s; r[4] = -s; r[5] = c; return r; },
  ];
  for (let i = 0; i < 3; i++) {
    const deg = rotationDeg?.[i] ?? 0;
    if (deg) m = multiply(m, axes[i](deg * Math.PI / 180));
  }
  const sc = identity();
  const sv = Array.isArray(scale) ? scale : [scale, scale, scale];
  sc[0] = sv[0]; sc[5] = sv[1]; sc[10] = sv[2];
  return multiply(m, sc);
}

// Orbit camera (drag / wheel / touch via pointer events).
let azimuth = 0.7, polar = 1.05, distance = 6.5;
let dragging = null;
canvas.addEventListener('pointerdown', (e) => { dragging = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  azimuth -= (e.clientX - dragging.x) * 0.008;
  polar = Math.min(1.45, Math.max(0.25, polar - (e.clientY - dragging.y) * 0.008));
  dragging = { x: e.clientX, y: e.clientY };
});
canvas.addEventListener('pointerup', () => { dragging = null; });
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  distance = Math.min(14, Math.max(3, distance + Math.sign(e.deltaY) * 0.5));
}, { passive: false });

let frame = 0;
function render() {
  const eye = [
    distance * Math.sin(polar) * Math.sin(azimuth),
    distance * Math.cos(polar),
    distance * Math.sin(polar) * Math.cos(azimuth),
  ];
  const vp = multiply(
    perspective(Math.PI / 3, canvas.width / canvas.height, 0.1, 100),
    lookAt(eye, [0, 0.2, 0], [0, 1, 0]));
  const meshes = [{ geometry: ground }];
  for (const o of objects)
    meshes.push({ geometry: boxGeometry, model: modelMatrix(o.position, o.rotation, 1) });
  // Dynamic physics bodies draw at their body position, sized by
  // the body (fixed floor body is the ground plane, not drawn).
  for (const b of dynamicBodies()) {
    const size = b.kind === 'box' ? b.size
      : b.kind === 'capsule' ? [b.size[1] * 2, (b.size[0] + b.size[1]) * 2, b.size[1] * 2]
      : [b.size[0] * 2, b.size[0] * 2, b.size[0] * 2];
    meshes.push({ geometry: boxGeometry, model: modelMatrix(b.position, b.eulerDeg || [0, 0, 0], size) });
  }
  // Visible light marker so the orbit itself is obvious.
  meshes.push({ geometry: boxGeometry, castShadow: false,
    model: modelMatrix(light.position, [0, 0, 0], 0.18),
    emissive: light.color.map((c) => c * 1.6) });
  const stats = renderer.render({ meshes, viewProj: vp, cameraPosition: eye,
    clearColor: [0.04, 0.06, 0.09, 1], shading: 'lit', ambient: 0.16,
    light: { position: light.position, color: light.color, intensity: light.intensity,
      // Point-light cube shadows (#250): physics boxes cast ground
      // shadows under the Python-driven orbiting light.
      shadow: shadowsOn ? { mapSize: 1024, bias: 0.0015,
        normalBias: 0.02, near: 0.1, far: 25 } : false } });
  frame++;
  report.frame = frame;
  report.shadowsOn = shadowsOn;
  report.drawCalls = stats.drawCalls;
  report.error = renderer.error();
  syncReport();
}

// --- Run / re-run ---
const RESET_SRC = [
  'candela.scene.clear()',
  'candela.physics.clear()',
  'candela.light.set_intensity(1.0)',
  'candela.light.set_color((1.0, 1.0, 1.0))',
  'candela.light.set_position((0.0, 2.0, 0.0))',
].join('\n');
async function runScript(source) {
  if (running) return { ok: false, error: 'already running' };
  running = true;
  runBtn.disabled = true;
  statusEl.textContent = 'running…';
  try {
    await send({ kind: 'clear-handlers' });
    report.physics = { startY: null, restY: null, fell: false, settled: false, rotated: false, startEuler: null, settledEuler: null };
    const reset = await send({ kind: 'run', source: RESET_SRC });
    if (!reset.ok) throw new Error(reset.error);
    applyState(reset);
    const res = await Promise.race([
      send({ kind: 'run', source }),
      new Promise((resolve) => setTimeout(
        () => resolve({ ok: false, error: 'script timed out after 15s (worker may still be busy)' }),
        15000)),
    ]);
    runCount++;
    if (res.ok) {
      applyState(res);
      lastError = null;
      statusEl.textContent = `ok — ${report.boxCount} box(es) in scene`;
      pyoutEl.classList.remove('error');
      pyoutEl.textContent = res.output || '(no print output)';
    } else {
      lastError = res.error;
      statusEl.textContent = 'error — see output below';
      pyoutEl.classList.add('error');
      pyoutEl.textContent = (res.output ? res.output + '\n' : '') + res.error;
    }
    syncReport();
    return res;
  } catch (e) {
    lastError = String(e && e.message || e);
    statusEl.textContent = 'error — see output below';
    pyoutEl.classList.add('error');
    pyoutEl.textContent = lastError;
    syncReport();
    return { ok: false, error: lastError };
  } finally {
    running = false;
    runBtn.disabled = false;
  }
}
runBtn.addEventListener('click', () => { void runScript(scriptEl.value); });
resetBtn.addEventListener('click', () => {
  scriptEl.value = defaultScript;
  void runScript(defaultScript);
});
scriptEl.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') void runScript(scriptEl.value);
});

// --- Frame loop: render continuously; tick Python (animate
// handlers) whenever the worker is free and no run is in flight ---
let tickInFlight = false;
let lastTickAt = performance.now();
function loop(now) {
  render();
  if (ticking && !running && !tickInFlight) {
    const dt = Math.min(0.1, Math.max(0.001, (now - lastTickAt) / 1000));
    lastTickAt = now;
    tickInFlight = true;
    send({ kind: 'tick', dt }).then((res) => {
      tickInFlight = false;
      if (res.ok) { tickCount = res.tickCount; applyState(res); }
      else if (!lastError) { lastError = res.error; syncReport(); }
    });
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// --- Boot: ping, deliberate error leg, default run, animation
// proof, then publish the headless contract ---
async function boot() {
  const ping = await send({ kind: 'ping' });
  if (!ping.ok) throw new Error('ping failed: ' + ping.error);
  report.loadMs = ping.loadMs ?? null;
  report.version = ping.version ?? null;
  const errCase = await send({ kind: 'run', source: "raise ValueError('m5 gate boom')" });
  report.errorCase = errCase.error ?? null;
  const first = await runScript(defaultScript);
  if (!first.ok) throw new Error('default script failed: ' + first.error);
  // Animation + physics proof: ticks advance, the light moves,
  // and the dropped box falls and settles on the ground.
  const lightStart = [...light.position];
  const tickStart = tickCount;
  ticking = true; // animate handlers run; contract publishes after proof
  syncReport();
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    const moved = Math.hypot(
      light.position[0] - lightStart[0],
      light.position[1] - lightStart[1],
      light.position[2] - lightStart[2]);
    if (tickCount - tickStart >= 15 && moved > 0.1 && report.physics.settled) {
      report.lightMoved = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  report.ok = report.boxCount >= 1 && report.lightMoved && report.physics.settled && !!report.errorCase;
  published = true;
  syncReport();
  log('m5 demo:', report.ok
    ? `ok — boxes=${report.boxCount} restY=${report.physics.restY} light=${JSON.stringify(light.position)} ticks=${tickCount} loadMs=${report.loadMs}`
    : 'FAILED');
  log('M5_JSON: ' + JSON.stringify(report));
  log('done');
}
boot().catch((e) => {
  const msg = String(e && e.message || e);
  report.ok = false; report.error = msg;
  published = true; syncReport();
  statusEl.textContent = 'error: ' + msg;
  pyoutEl.classList.add('error');
  pyoutEl.textContent = msg;
  log('FAILED: ' + msg);
  log('M5_JSON: ' + JSON.stringify(report));
  log('done');
});
</script>
</body></html>
"""


def main() -> int:
    html_text = TEMPLATE.replace(
        "__PRELUDE_JSON__", json.dumps(prelude)
    ).replace(
        "__BACKEND_JSON__", json.dumps(backend_js)
    ).replace(
        "__DEFAULT_SCRIPT_HTML__", html.escape(default_script)
    )
    out = ROOT / "apps/web/m5-demo.html"
    if "--check" in sys.argv:
        current = out.read_text().replace("\r\n", "\n")
        if current != html_text.replace("\r\n", "\n"):
            print(f"build-m5-demo: {out.relative_to(ROOT)} is out of sync — run python3 scripts/build-m5-demo.py")
            return 1
        print(f"build-m5-demo: {out.relative_to(ROOT)} in sync")
        return 0
    out.write_text(html_text)
    print(f"wrote {out.relative_to(ROOT)} ({len(html_text)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
