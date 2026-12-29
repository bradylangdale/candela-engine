#!/usr/bin/env node
// M4-4 (#179) demo-gate proof: drives apps/web/m4-demo.html on the
// WebGL2/SwiftShader launch profile (scripts/harness.mjs) and asserts
// the __candelaPython contract: Pyodide loaded, physics sandbox bodies
// move with real collision/contact-force counts, the light ramps and
// toggles from Python, a hot reload leaves exactly one handler set,
// per-tick overhead < 1 ms, warm second load reported, error drain
// clean apart from the deliberate error leg.
//   node scripts/m4-demo-check.mjs [--out m4-demo-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'm4-demo-check.json';
const profile = process.argv.includes('--profile')
  ? process.argv[process.argv.indexOf('--profile') + 1] : 'webgl2';
const timeoutMs = 120000; // Pyodide CDN load is the long pole
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.py': 'text/plain', '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  const reqPath = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '');
  // gate page fetches sibling .py files; serve them from examples/ here
  if (['physics-sandbox.py', 'light-playground.py'].includes(reqPath.split('/').pop())) {
    const ex = join(root, 'examples', reqPath.split('/').pop());
    if (existsSync(ex)) { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(readFileSync(ex)); return; }
  }
  const path = normalize(join(root, reqPath));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

async function runOnce() {
  const record = { url: `${base}/apps/web/m4-demo.html`, profile, ok: false, failures: [], report: null };
const fail = (msg) => record.failures.push(msg);

const browser = await puppeteer.launch(launchOptions(profile));
try {
  const page = await browser.newPage();
  // Offline/sandboxed runners: CANDELA_PYODIDE_DIR points at a local
  // pyodide npm package; CDN requests are served from it (#217).
  const pyodideDir = process.env.CANDELA_PYODIDE_DIR;
  if (pyodideDir) {
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      const prefix = 'https://cdn.jsdelivr.net/pyodide/v0.27.4/full/';
      if (url.startsWith(prefix)) {
        const file = join(pyodideDir, url.slice(prefix.length).split(/[?#]/)[0]);
        if (existsSync(file)) {
          const type = file.endsWith('.wasm') ? 'application/wasm'
            : file.endsWith('.json') ? 'application/json'
            : file.endsWith('.zip') ? 'application/zip'
            : 'text/javascript';
          req.respond({ status: 200, contentType: type, headers: { 'Access-Control-Allow-Origin': '*' }, body: readFileSync(file) });
          return;
        }
      }
      req.continue();
    });
  }
  await page.goto(`${base}/apps/web/m4-demo.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForFunction(() => window.__candelaPython !== undefined, { timeout: timeoutMs });
  record.report = await page.evaluate(() => window.__candelaPython);
  const r = record.report ?? {};
  if (r.ok !== true) fail(`ok=${r.ok}`);
  if (!(typeof r.loadMs === 'number' && r.loadMs > 0)) fail(`loadMs=${r.loadMs}`);
  if (!(typeof r.warmLoadMs === 'number' && r.warmLoadMs > 0)) fail(`warmLoadMs=${r.warmLoadMs}`);
  if (!(r.warmLoadMs < 2000)) fail(`warmLoadMs=${r.warmLoadMs} >= 2000ms budget`);
  if (!r.version) fail('version missing');
  if (!r.physics) fail('physics report missing');
  else {
    if (r.physics.body_count < 4) fail(`physics body_count=${r.physics.body_count} < 4`);
    if (!(r.physics.collisions > 0)) fail(`physics collisions=${r.physics.collisions}`);
    if (!(r.physics.forces > 0)) fail(`physics forces=${r.physics.forces}`);
    if (!(r.physics.ticks >= 30)) fail(`physics ticks=${r.physics.ticks} < 30`);
  }
  if (!r.light) fail('light report missing');
  else {
    if (!(r.light.ticks >= 10)) fail(`light ticks=${r.light.ticks} < 10`);
    if (r.light.toggles < 1) fail(`light toggles=${r.light.toggles}`);
    if (Math.abs((r.light.light?.intensity ?? -1) - 3.0) > 0.001) fail(`light intensity=${r.light.light?.intensity} != 3.0 after toggle`);
    if (JSON.stringify(r.light.light?.color) !== '[1,0.8,0.6]') fail(`light color=${JSON.stringify(r.light.light?.color)}`);
    if ((r.light.scene ?? []).length !== 2) fail(`light scene props=${(r.light.scene ?? []).length} != 2`);
  }
  if (!r.reload) fail('reload report missing');
  else if (r.reload.ticks !== 5) fail(`reload ticks=${r.reload.ticks} != 5 (v2 only)`);
  if (r.reloadSpawnHandlerCount !== 1) fail(`reloadSpawnHandlerCount=${r.reloadSpawnHandlerCount} != 1`);
  if (!(typeof r.tickOverheadMs === 'number' && r.tickOverheadMs >= 0)) fail(`tickOverheadMs=${r.tickOverheadMs}`);
  if (!(r.tickOverheadMs < 1)) fail(`tickOverheadMs=${r.tickOverheadMs} >= 1ms budget`);
  if (!r.errorCase) fail('error leg did not surface');
  if (!Array.isArray(r.errors) || r.errors.length !== 0) fail(`error drain=${JSON.stringify(r.errors)}`);
  const expectedLane = profile.startsWith('webgpu') ? 'webgpu' : 'webgl2';
  let pixels = null;
  if (expectedLane === 'webgpu' || r.lane === 'webgpu') {
    // WebGPU lane proves pixels in-page via copyTextureToBuffer readback.
    // Branch on expectedLane too: a setup throw after the canvas was
    // claimed with 'webgpu' leaves r.lane === 'none', and
    // getContext('webgl2') on that canvas returns null.
    pixels = r.canvasNonBgPixels;
    if (!r.gpu?.format) fail(`gpu.format=${r.gpu?.format}`);
    if (!Array.isArray(r.gpuErrors) || r.gpuErrors.length !== 0) fail(`gpuErrors=${JSON.stringify(r.gpuErrors)}`);
  } else {
    pixels = await page.evaluate(() => {
      const c = document.querySelector('#scene');
      const gl = c.getContext('webgl2');
      if (!gl) return null; // canvas claimed by another context — fall through to the >=100 check
      const px = new Uint8Array(c.width * c.height * 4);
      gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let nonBg = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i] > 20 || px[i + 1] > 20 || px[i + 2] > 20) nonBg++;
      return nonBg;
    });
  }
  record.canvasNonBgPixels = pixels;
  if (!(typeof pixels === 'number' && pixels >= 100)) fail(`canvas non-background pixels=${pixels} < 100`);
  if (r.lane !== expectedLane) fail(`lane=${r.lane} != ${expectedLane} (profile ${profile})`);
  if (!(typeof r.drawCalls === 'number' && r.drawCalls > 0)) fail(`drawCalls=${r.drawCalls}`);
  if (!(typeof r.fps === 'number' && r.fps > 0)) fail(`fps=${r.fps}`);
} finally {
  await browser.close();
}
  record.ok = record.failures.length === 0;
  return record;
}

// Main-push CI flakes (2026-12-28, runs 52387934863 / 52397412683
// attempt 1): m4-demo fails in ~8s on push, passes on rerun and on
// the PR head with an identical tree. The only assertions that can
// flip that fast are the wall-clock budgets (warm load, per-tick
// overhead, fps) on a contended runner. Retry ONCE when every
// failure is timing-only; budgets are unchanged and must pass on
// the retry, and both attempts are recorded in the artifact. Any
// functional failure (physics/light/reload/pixels/errors) fails
// immediately with no retry.
//
// Same treatment for the adapter-enumeration flake (2026-12-28/29,
// PR #230 runs 52422967326 / 52446371822): on the webgpu-vulkan
// profile the runner's SwiftShader Vulkan adapter intermittently
// fails to enumerate, the engine correctly falls back to webgl2,
// and the SOLE failure is lane=webgl2 != webgpu with every other
// leg (physics/light/pixels/format) green; identical trees pass
// on other runs. Retry ONCE when that is the only failure — the
// retry must still prove the full webgpu lane, so a genuinely
// broken adapter path fails both attempts.
const TIMING_FAILURE = /^(warmLoadMs=.*budget|tickOverheadMs=.*budget|fps=)/;
const LANE_FALLBACK_FAILURE = /^lane=webgl2 != webgpu \(profile webgpu-vulkan\)$/;
let record = await runOnce();
if (!record.ok && record.failures.length > 0
    && (record.failures.every((f) => TIMING_FAILURE.test(f))
      || (record.failures.length === 1
        && LANE_FALLBACK_FAILURE.test(record.failures[0])))) {
  const firstAttempt = { failures: record.failures, report: record.report };
  record = await runOnce();
  record.firstAttempt = firstAttempt;
  record.retried = true;
}

writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify({ ok: record.ok, failures: record.failures, canvasNonBgPixels: record.canvasNonBgPixels, retried: record.retried ?? false }));
if (!record.ok) console.log(`::error::m4-demo-check failures: ${record.failures.join('; ')}`);
process.exit(record.ok ? 0 : 1);
