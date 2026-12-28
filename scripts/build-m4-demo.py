#!/usr/bin/env python3
"""Generate apps/web/m4-demo.html (#179 M4 demo gate).

The page's worker twin embeds LUMEN_PYTHON_PRELUDE verbatim from
packages/python-bridge/src/worker-source.ts (JSON-escaped), so the
demo can never drift from the bridge prelude the tests prove.
Regenerate with:  python3 scripts/build-m4-demo.py
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ws = (ROOT / "packages/python-bridge/src/worker-source.ts").read_text()
start = ws.index("LUMEN_PYTHON_PRELUDE = `") + len("LUMEN_PYTHON_PRELUDE = `")
end = ws.index("\n`;", start)
prelude = ws[start:end]

import json

html = f"""<!doctype html>
<!-- M4-4 (#179): M4 demo gate. Fetches examples/physics-sandbox.py and
     examples/light-playground.py from the repo root, loads both through
     the Pyodide worker (prelude embedded verbatim from
     packages/python-bridge/src/worker-source.ts), ticks physics, reads
     demo_report() back, then hot-reloads the physics example
     (clear-handlers + unique loadId) and proves the second version's
     handlers only. Contract: window.__lumenPython reports ok, worker
     loadMs + warm second-load ms, version, physics + light reports,
     reload ticks, tick overhead, and the error drain. Regenerate:
     python3 scripts/build-m4-demo.py -->
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Lumen M4 — demo gate (#179)</title>
<style>body{{font:14px/1.5 system-ui;margin:2rem;background:#0d1117;color:#e6edf3;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}}pre{{background:#161b22;padding:1rem;border-radius:8px;white-space:pre-wrap;word-break:break-word}}canvas{{border:1px solid #30363d;background:#111}}</style></head>
<body>
<h1>Lumen M4 — demo gate</h1>
<p>Physics sandbox + light playground, both driven from Python through the <code>lumen</code> API (Pyodide v0.27.4 worker). Bodies drawn from physics readback below.</p>
<canvas id="scene" width="480" height="270"></canvas>
<pre id="out">running…</pre>
<script type="module">
const out = document.querySelector('#out');
const log = (...a) => {{ out.textContent += '\\n' + a.join(' '); }};
const CDN = 'https://cdn.jsdelivr.net/pyodide/v0.27.4/full';
const PRELUDE = {json.dumps(prelude)};

const workerSrc = `
const CDN = {json.dumps('https://cdn.jsdelivr.net/pyodide/v0.27.4/full')};
// Double-escaped: the outer template literal un-escapes once, leaving a
// JSON string literal the worker can parse.
const PRELUDE = {json.dumps(prelude).replace(chr(92), chr(92) + chr(92))};
const t0 = performance.now();
let py = null, loadMs = null, version = null;
const loadedIds = new Set();
function reportState() {{
  const objects = JSON.parse(py.runPython("import json; json.dumps(lumen.scene.state())"));
  const physics = JSON.parse(py.runPython("import json; json.dumps(lumen.physics.state())"));
  const light = JSON.parse(py.runPython("import json; json.dumps(lumen.light.state())"));
  return {{ objects, physics, light }};
}}
async function init() {{
  const {{ loadPyodide }} = await import(CDN + '/pyodide.mjs');
  py = await loadPyodide({{ indexURL: CDN }});
  loadMs = Math.round(performance.now() - t0);
  version = py.versionString || py.version || '0.27.4';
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
      const raw = await py.runPythonAsync("import json; json.dumps(lumen._tick(" + JSON.stringify(Number(e.data.dt) || 1/60) + "))");
      const tick = JSON.parse(String(raw));
      const s = reportState();
      postMessage({{ id, ok: true, tickCount: tick.tickCount, overheadMs: tick.overheadMs, physics: s.physics, light: s.light }});
      return;
    }}
    if (kind === 'event') {{
      const payloadPy = e.data.payload === null || e.data.payload === undefined ? 'None' : JSON.stringify(e.data.payload);
      const raw = await py.runPythonAsync("import json; json.dumps({{ 'handlerCount': lumen.input.emit(" + JSON.stringify(e.data.name) + ", " + payloadPy + ")}})");
      postMessage({{ id, ok: true, handlerCount: JSON.parse(String(raw)).handlerCount }});
      return;
    }}
    if (kind === 'clear-handlers') {{ await py.runPythonAsync('lumen._clear_handlers()'); postMessage({{ id, ok: true }}); return; }}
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
const failEarly = (e) => {{ const msg = String(e && e.message || e); log('FAILED: ' + msg); window.__lumenPython = {{ ok: false, error: msg }}; window.__lumen = {{ ok: false, frame: 0, drawCalls: 0, fps: 0, lane: 'none', error: msg, python: window.__lumenPython }}; log('done'); }};
let physicsSrc, lightSrc;
try {{
  physicsSrc = await fetchText('physics-sandbox.py');
  lightSrc = await fetchText('light-playground.py');
}} catch (e) {{ failEarly(e); throw e; }}
const ping = await send({{ kind: 'ping' }});
if (!ping.ok) {{ failEarly(new Error('ping failed: ' + ping.error)); throw new Error('ping failed: ' + ping.error); }}

// Physics leg: load, tick 30 frames, read the report back.
const physLoad = await send({{ kind: 'load', source: physicsSrc, loadId: 'm4-physics-v1' }});
let tickOverheadMs = null, tickCount = 0, lastTickPhysics = null;
for (let i = 0; i < 30; i++) {{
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

// Render: WebGPU lane first (adapter + error scope + per-body disc draw
// at post-tick positions, color modulated by the Python light readback),
// WebGL2 fallback. drawCalls/fps are measured, not hardcoded; fps is
// frames over a timed rAF window on the chosen lane.
const bodiesForDraw = (physicsReport?.bodies ?? lastTickPhysics ?? physLoad.physics ?? []);
const lightState = lightReport?.light ?? {{}};
let lane = 'none', drawCalls = 0, fps = 0, canvasNonBgPixels = null;
let gpuInfo = null, gpuErrors = [];
const canvas = document.querySelector('#scene');
const seg = 24;
const discVerts = (cx, cy, r) => {{
  const buf = new Float32Array(seg * 3 * 2);
  for (let i = 0; i < seg; i++) {{
    const a0 = 2 * Math.PI * i / seg, a1 = 2 * Math.PI * (i + 1) / seg;
    buf[i * 6] = cx; buf[i * 6 + 1] = cy;
    buf[i * 6 + 2] = cx + r * Math.cos(a0); buf[i * 6 + 3] = cy + r * Math.sin(a0);
    buf[i * 6 + 4] = cx + r * Math.cos(a1); buf[i * 6 + 5] = cy + r * Math.sin(a1);
  }}
  return buf;
}};
const bodyColor = (b, brightness, lc) => b.fixed
  ? [0.19, 0.22, 0.24]
  : [lc[0] * brightness, lc[1] * brightness, lc[2] * brightness];
const bodyXY = (b) => {{
  const px = 240 + (b.position?.[0] ?? 0) * 40, py = 220 - (b.position?.[1] ?? 0) * 40;
  return [ (Math.max(10, Math.min(470, px)) / canvas.width) * 2 - 1,
           1 - (Math.max(10, Math.min(260, py)) / canvas.height) * 2,
           ((b.fixed ? 60 : 12) / Math.min(canvas.width, canvas.height)) * 2 ];
}};
async function tryWebGPU() {{
  if (!('gpu' in navigator)) return null;
  let adapter = null;
  for (let attempt = 0; attempt < 2 && !adapter; attempt++) {{
    try {{ adapter = await navigator.gpu.requestAdapter({{}}); }} catch {{ adapter = null; }}
  }}
  if (!adapter) return null;
  const info = adapter.info ?? {{}};
  const device = await adapter.requestDevice();
  device.addEventListener('uncaptured-error', e => gpuErrors.push('uncaptured-error: ' + e.error.message));
  device.pushErrorScope('validation');
  const format = navigator.gpu.getPreferredCanvasFormat();
  const module = device.createShaderModule({{ code:
    '@vertex fn v(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> {{\\n' +
    '  return vec4<f32>(pos, 0.0, 1.0); }}\\n' +
    '@group(0) @binding(0) var<uniform> c: vec3<f32>;\\n' +
    '@fragment fn f() -> @location(0) vec4<f32> {{ return vec4<f32>(c, 1.0); }}' }});
  const bindGroupLayout = device.createBindGroupLayout({{ entries: [{{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {{ type: 'uniform' }} }}] }});
  const pipelineLayout = device.createPipelineLayout({{ bindGroupLayouts: [bindGroupLayout] }});
  const pipeline = device.createRenderPipeline({{
    layout: pipelineLayout,
    vertex: {{ module, entryPoint: 'v', buffers: [{{ arrayStride: 8,
      attributes: [{{ format: 'float32x2', offset: 0, shaderLocation: 0 }}] }}] }},
    fragment: {{ module, entryPoint: 'f', targets: [{{ format }}] }},
    primitive: {{ topology: 'triangle-list' }},
  }});
  const uniformBuf = device.createBuffer({{ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }});
  const bindGroup = device.createBindGroup({{ layout: bindGroupLayout,
    entries: [{{ binding: 0, resource: {{ buffer: uniformBuf }} }}] }});
  const vb = device.createBuffer({{ size: seg * 3 * 2 * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }});
  // Claim the canvas only after setup succeeds, so a setup throw leaves
  // the WebGL2 fallback free to take the context.
  const ctx = canvas.getContext('webgpu', {{ preserveDrawingBuffer: true }});
  ctx.configure({{ device, format, alphaMode: 'opaque' }});
  const drawDiscs = (view, clearValue) => {{
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({{ colorAttachments: [{{ view, clearValue,
      loadOp: 'clear', storeOp: 'store' }}] }});
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    const brightness = Math.max(0.15, Math.min(1.0, (lightState.intensity ?? 1.0) / 3.0));
    const lc = Array.isArray(lightState.color) ? lightState.color : [1, 0.8, 0.6];
    for (const b of bodiesForDraw) {{
      const [cx, cy, r] = bodyXY(b);
      const [cr, cg, cb] = bodyColor(b, brightness, lc);
      device.queue.writeBuffer(uniformBuf, 0, new Float32Array([cr, cg, cb, 1.0]));
      device.queue.writeBuffer(vb, 0, discVerts(cx, cy, r));
      pass.setVertexBuffer(0, vb);
      pass.draw(seg * 3);
      drawCalls++;
    }}
    pass.end();
    device.queue.submit([enc.finish()]);
  }};
  // Offscreen proof first (canvas textures recycle in headless Chrome):
  // render one frame offscreen, read back, count non-background pixels.
  const offTex = device.createTexture({{ size: {{ width: canvas.width, height: canvas.height }},
    format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }});
  drawDiscs(offTex.createView(), {{ r: 0.066, g: 0.066, b: 0.066, a: 1 }});
  const readbackBytesPerRow = Math.ceil(canvas.width * 4 / 256) * 256;
  const readback = device.createBuffer({{ size: readbackBytesPerRow * canvas.height,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }});
  const enc2 = device.createCommandEncoder();
  enc2.copyTextureToBuffer({{ texture: offTex, origin: {{ x: 0, y: 0, z: 0 }} }},
    {{ buffer: readback, bytesPerRow: readbackBytesPerRow, rowsPerImage: canvas.height }},
    {{ width: canvas.width, height: canvas.height, depthOrArrayLayers: 1 }});
  device.queue.submit([enc2.finish()]);
  try {{ await device.queue.onSubmittedWorkDone(); }} catch (e) {{ gpuErrors.push('onSubmittedWorkDone: ' + (e && e.message || e)); }}
  await readback.mapAsync(GPUMapMode.READ);
  const bytes = new Uint8Array(readback.getMappedRange());
  let nonBg = 0;
  for (let row = 0; row < canvas.height; row++)
    for (let i = row * readbackBytesPerRow; i < row * readbackBytesPerRow + canvas.width * 4; i += 4)
      if (bytes[i] > 20 || bytes[i + 1] > 20 || bytes[i + 2] > 20) nonBg++;
  canvasNonBgPixels = nonBg;
  readback.unmap(); offTex.destroy();
  // Visible canvas frames, timed rAF window for measured fps.
  const frames = 12;
  const t0 = performance.now();
  await new Promise((resolve) => {{ let n = 0; const step = () => {{
    drawDiscs(ctx.getCurrentTexture().createView(), {{ r: 0.066, g: 0.066, b: 0.066, a: 1 }});
    if (++n >= frames) resolve(); else requestAnimationFrame(step);
  }}; requestAnimationFrame(step); }});
  fps = Math.round(frames / ((performance.now() - t0) / 1000));
  gpuInfo = {{ adapter: adapter.description || '', vendor: info.vendor ?? null,
    device: info.device ?? null, architecture: info.architecture ?? null,
    isFallbackAdapter: adapter.isFallbackAdapter ?? null, format }};
  // Teardown after all frames are drawn: a dropped instance in
  // onSubmittedWorkDone/popErrorScope (Vulkan/SwiftShader) must not
  // discard the measured lane — only a real scope validation error
  // counts against the error drain.
  try {{ await device.queue.onSubmittedWorkDone(); }} catch {{}}
  try {{
    const scopeErr = await device.popErrorScope();
    if (scopeErr) gpuErrors.push('validation: ' + scopeErr.message);
  }} catch {{}}
  return 'webgpu';
}}
try {{
  lane = await tryWebGPU() ?? 'none';
}} catch (e) {{
  gpuErrors.push('webgpu setup: ' + String(e && e.message || e));
  lane = 'none';
}}
if (lane === 'none') {{
  const gl = canvas.getContext('webgl2', {{ preserveDrawingBuffer: true }});
  if (gl) {{
    lane = 'webgl2';
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, 'attribute vec2 p; void main(){{ gl_Position = vec4(p, 0.0, 1.0); }}');
    gl.compileShader(vs);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, 'precision mediump float; uniform vec3 c; void main(){{ gl_FragColor = vec4(c, 1.0); }}');
    gl.compileShader(fs);
    const prog = gl.createProgram(); gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog); gl.useProgram(prog);
    const vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, seg * 3 * 2 * 4, gl.DYNAMIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const colorLoc = gl.getUniformLocation(prog, 'c');
    const renderFrame = () => {{
      gl.clearColor(0.066, 0.066, 0.066, 1.0); gl.clear(gl.COLOR_BUFFER_BIT);
      const brightness = Math.max(0.15, Math.min(1.0, (lightState.intensity ?? 1.0) / 3.0));
      const lc = Array.isArray(lightState.color) ? lightState.color : [1, 0.8, 0.6];
      for (const b of bodiesForDraw) {{
        const [cx, cy, r] = bodyXY(b);
        const [cr, cg, cb] = bodyColor(b, brightness, lc);
        gl.uniform3f(colorLoc, cr, cg, cb);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, discVerts(cx, cy, r));
        gl.drawArrays(gl.TRIANGLES, 0, seg * 3);
        drawCalls++;
      }}
    }};
    const frames = 12;
    const t0 = performance.now();
    await new Promise((resolve) => {{ let n = 0; const step = () => {{ renderFrame(); if (++n >= frames) resolve(); else requestAnimationFrame(step); }}; requestAnimationFrame(step); }});
    fps = Math.round(frames / ((performance.now() - t0) / 1000));
    renderFrame(); // final frame left in the buffer for pixel checks
  }} else {{
    log('WebGL2 unavailable — no lane draw');
  }}
}}
report.lane = lane; report.drawCalls = drawCalls; report.fps = fps;
report.gpu = gpuInfo; report.gpuErrors = gpuErrors; report.canvasNonBgPixels = canvasNonBgPixels;
window.__lumenPython = report;
window.__lumen = {{ ok: report.ok, frame: 1, drawCalls, fps, lane, error: report.error ?? null, python: report }};
log('m4 gate:', report.ok ? `ok — physics ticks=${{physicsReport?.ticks}} collisions=${{physicsReport?.collisions}} light=${{JSON.stringify(lightReport?.light)}} reloadTicks=${{reloadReport?.ticks}} warmLoad=${{warmLoadMs}}ms` : 'FAILED');
log('PYTHON_JSON: ' + JSON.stringify(report));
log('done');
worker.terminate();
</script>
</body></html>
"""
out = ROOT / "apps/web/m4-demo.html"
out.write_text(html)
print(f"wrote {out} ({len(html)} bytes, prelude {len(prelude)} chars)")
