#!/usr/bin/env python3
"""Generate apps/web/m5-demo.html (#202 M5 dynamic-lighting demo).

Same pattern as scripts/build-m4-demo.py: the page's worker twin
embeds LUMEN_PYTHON_PRELUDE verbatim from
packages/python-bridge/src/worker-source.ts (JSON-escaped), so the
demo can never drift from the bridge prelude the tests prove. The
editor's default script is examples/m5-dynamic-lighting.py,
embedded verbatim into the textarea.
Regenerate with:  python3 scripts/build-m5-demo.py
"""
import html
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ws = (ROOT / "packages/python-bridge/src/worker-source.ts").read_text()
start = ws.index("LUMEN_PYTHON_PRELUDE = `") + len("LUMEN_PYTHON_PRELUDE = `")
end = ws.index("\n`;", start)
prelude = ws[start:end]
default_script = (ROOT / "examples/m5-dynamic-lighting.py").read_text()

TEMPLATE = r"""<!doctype html>
<!-- M5 demo (#202): dynamic lighting + editable Python. A WebGL2
     scene (ground + boxes from apps/web/shared.js geometry) lit by
     a point light driven from Python through lumen.light; the
     script in the editor runs in the Pyodide v0.27.4 worker
     (prelude embedded verbatim from
     packages/python-bridge/src/worker-source.ts, default script
     verbatim from examples/m5-dynamic-lighting.py). Run/Re-run
     clears the previous run's handlers + spawned objects and
     resets the light before executing. Contract: window.__lumenM5
     (+ window.__lumen, M5_JSON line in #out) reports ok, lane,
     boxCount, light state + lightMoved animation proof, the
     deliberate error case, runCount and lastError; published only
     after the default run + animation proof so headless gates
     never read a half-booted page. Pyodide loads from the jsDelivr
     CDN, so first load needs network (not in the PWA offline
     shell precache). Regenerate: python3 scripts/build-m5-demo.py -->
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lumen M5 — dynamic lighting + Python (#202)</title>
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
<h1>Lumen M5 — dynamic lighting + editable Python</h1>
<p>The light orbiting the box is driven from the Python script below
(<code>lumen.light</code> in an <code>lumen.animate</code> handler, Pyodide
worker). Edit the script — move the box, add more
<code>lumen.scene.spawn("box", ...)</code> lines, change the light — then hit
<strong>Run / Re-run</strong>. Re-running clears the previous run's boxes and
handlers first. Drag the scene to orbit.</p>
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
import { lookAt, perspective, multiply, cubeGeometry, groundGeometry } from './shared.js';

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

// --- Pyodide worker (twin of the bridge worker; state + light ride
// every reply so the render loop always draws the latest Python
// scene, and print() output is captured per run) ---
const workerSrc = `
const CDN = ${JSON.stringify(CDN)};
const PRELUDE = ${JSON.stringify(PRELUDE)};
const t0 = performance.now();
let py = null, loadMs = null, version = null;
const loadedIds = new Set();
let stdoutBuf = [];
function reportState() {
  const objects = JSON.parse(py.runPython("import json; json.dumps(lumen.scene.state())"));
  const light = JSON.parse(py.runPython("import json; json.dumps(lumen.light.state())"));
  return { objects, light };
}
async function init() {
  const { loadPyodide } = await import(CDN + '/pyodide.mjs');
  py = await loadPyodide({ indexURL: CDN });
  loadMs = Math.round(performance.now() - t0);
  version = py.versionString || py.version || '0.27.4';
  py.setStdout({ batched: (s) => stdoutBuf.push(s) });
  py.setStderr({ batched: (s) => stdoutBuf.push(s) });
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
        output: stdoutBuf.join('\\n'), state: s.objects, light: s.light });
      return;
    }
    if (kind === 'tick') {
      stdoutBuf = [];
      const raw = await py.runPythonAsync("import json; json.dumps(lumen._tick(" + JSON.stringify(Number(e.data.dt) || 1/60) + "))");
      const tick = JSON.parse(String(raw));
      const s = reportState();
      postMessage({ id, ok: true, tickCount: tick.tickCount,
        overheadMs: tick.overheadMs, state: s.objects, light: s.light });
      return;
    }
    if (kind === 'clear-handlers') {
      await py.runPythonAsync('lumen._clear_handlers()');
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
let light = { intensity: 1.0, color: [1, 1, 1], position: [0, 2, 0] };
let tickCount = 0;
let runCount = 0;
let lastError = null;
let running = false;
let published = false;
let ticking = false;
const report = { ok: false, lane: 'webgl2', boxCount: 0, boxes: [],
  light, lightMoved: false, errorCase: null, loadMs: null,
  version: null, runCount: 0, tickCount: 0, lastError: null,
  frame: 0, drawCalls: 0, error: null };
function syncReport() {
  report.boxCount = objects.length;
  report.boxes = objects;
  report.light = light;
  report.runCount = runCount;
  report.tickCount = tickCount;
  report.lastError = lastError;
  if (published) {
    window.__lumenM5 = report;
    window.__lumen = { ok: report.ok, frame: report.frame,
      drawCalls: report.drawCalls, lane: report.lane,
      error: report.error, m5: report };
  }
}
function applyState(res) {
  if (Array.isArray(res.state)) objects = res.state;
  if (res.light) light = res.light;
  syncReport();
}

// --- WebGL2 renderer: ground + boxes, point light from Python ---
const canvas = document.querySelector('#scene');
const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true });
if (!gl) {
  const msg = 'WebGL2 unavailable';
  report.error = msg; published = true; syncReport();
  statusEl.textContent = 'error: ' + msg;
  log('FAILED: ' + msg); log('M5_JSON: ' + JSON.stringify(report)); log('done');
  throw new Error(msg);
}
function compile(type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src); gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS))
    throw new Error('shader: ' + gl.getShaderInfoLog(sh));
  return sh;
}
const prog = gl.createProgram();
gl.attachShader(prog, compile(gl.VERTEX_SHADER, `#version 300 es
layout(location=0) in vec3 pos;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 color;
uniform mat4 mvp;
uniform mat4 model;
out vec3 vNormal; out vec3 vWorld; out vec3 vColor;
void main() {
  vec4 world = model * vec4(pos, 1.0);
  vWorld = world.xyz;
  vNormal = normalize(mat3(model) * normal);
  vColor = color;
  gl_Position = mvp * vec4(pos, 1.0);
}`));
gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, `#version 300 es
precision highp float;
in vec3 vNormal; in vec3 vWorld; in vec3 vColor;
uniform vec3 lightPos; uniform vec3 lightColor;
uniform float lightIntensity; uniform float emissive;
uniform vec3 eyePos;
out vec4 frag;
void main() {
  if (emissive > 0.0) { frag = vec4(vColor * emissive, 1.0); return; }
  vec3 n = normalize(vNormal);
  vec3 toLight = lightPos - vWorld;
  float dist = length(toLight);
  vec3 l = toLight / max(dist, 0.001);
  float atten = 1.0 / (1.0 + 0.07 * dist * dist);
  float diffuse = max(dot(n, l), 0.0);
  vec3 v = normalize(eyePos - vWorld);
  vec3 h = normalize(l + v);
  float specular = pow(max(dot(n, h), 0.0), 48.0) * 0.35;
  vec3 lit = vColor * (0.16 + diffuse * atten * lightIntensity * lightColor)
    + specular * atten * lightIntensity * lightColor;
  frag = vec4(min(lit, vec3(1.0)), 1.0);
}`));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS))
  throw new Error('link: ' + gl.getProgramInfoLog(prog));
gl.useProgram(prog);
gl.enable(gl.DEPTH_TEST);
const uni = {};
for (const name of ['mvp', 'model', 'lightPos', 'lightColor', 'lightIntensity', 'emissive', 'eyePos'])
  uni[name] = gl.getUniformLocation(prog, name);

function makeMesh(geom) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, geom.data, gl.STATIC_DRAW);
  // shared.js interleaving: pos(3) normal(3) color(3), stride 36.
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 36, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 36, 12);
  gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 36, 24);
  const ibo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geom.indices, gl.STATIC_DRAW);
  return { vao, count: geom.indices.length };
}
const boxMesh = makeMesh(cubeGeometry(0.5));
const groundMesh = makeMesh(groundGeometry());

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
  const s = identity(); s[0] = s[5] = s[10] = scale;
  return multiply(m, s);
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
function drawMesh(mesh, model, vp, eye, emissive) {
  gl.bindVertexArray(mesh.vao);
  gl.uniformMatrix4fv(uni.model, false, model);
  gl.uniformMatrix4fv(uni.mvp, false, multiply(vp, model));
  gl.uniform3fv(uni.lightPos, light.position);
  gl.uniform3fv(uni.lightColor, light.color);
  gl.uniform1f(uni.lightIntensity, light.intensity);
  gl.uniform1f(uni.emissive, emissive);
  gl.uniform3fv(uni.eyePos, eye);
  gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
}
function render() {
  const eye = [
    distance * Math.sin(polar) * Math.sin(azimuth),
    distance * Math.cos(polar),
    distance * Math.sin(polar) * Math.cos(azimuth),
  ];
  const vp = multiply(
    perspective(Math.PI / 3, canvas.width / canvas.height, 0.1, 100),
    lookAt(eye, [0, 0.2, 0], [0, 1, 0]));
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0.04, 0.06, 0.09, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  let draws = 0;
  drawMesh(groundMesh, identity(), vp, eye, 0); draws++;
  for (const o of objects) {
    drawMesh(boxMesh, modelMatrix(o.position, o.rotation, 1), vp, eye, 0);
    draws++;
  }
  // Visible light marker so the orbit itself is obvious.
  drawMesh(boxMesh, modelMatrix(light.position, [0, 0, 0], 0.18), vp, eye, 1.6);
  draws++;
  frame++;
  report.frame = frame;
  report.drawCalls = draws;
  syncReport();
}

// --- Run / re-run ---
const RESET_SRC = [
  'lumen.scene.clear()',
  'lumen.light.set_intensity(1.0)',
  'lumen.light.set_color((1.0, 1.0, 1.0))',
  'lumen.light.set_position((0.0, 2.0, 0.0))',
].join('\n');
async function runScript(source) {
  if (running) return { ok: false, error: 'already running' };
  running = true;
  runBtn.disabled = true;
  statusEl.textContent = 'running…';
  try {
    await send({ kind: 'clear-handlers' });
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
      statusEl.textContent = `ok — ${objects.length} box(es) in scene`;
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
  // Animation proof: ticks advance and the light actually moves.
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
    if (tickCount - tickStart >= 15 && moved > 0.1) {
      report.lightMoved = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  report.ok = objects.length >= 1 && report.lightMoved && !!report.errorCase;
  published = true;
  syncReport();
  log('m5 demo:', report.ok
    ? `ok — boxes=${objects.length} light=${JSON.stringify(light.position)} ticks=${tickCount} loadMs=${report.loadMs}`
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
        "__DEFAULT_SCRIPT_HTML__", html.escape(default_script)
    )
    out = ROOT / "apps/web/m5-demo.html"
    out.write_text(html_text)
    print(f"wrote {out.relative_to(ROOT)} ({len(html_text)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
