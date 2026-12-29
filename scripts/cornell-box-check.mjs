#!/usr/bin/env node
// #234 demo-slice headless proof: drives apps/web/cornell-box-demo.html
// on the WebGL2/SwiftShader lane (GI on and GI off) and the
// WebGPU/SwiftShader lane. Asserts the __lumen contract
// (frame>=30, drawCalls==8, triangles==96, ok, glError null), the
// __lumenCornell CPU predictions from the live bake (floor bleeds
// red near the red wall, green near the green wall, centre neutral),
// and rendered pixels: floor near the red wall is red-tinted and
// near the green wall green-tinted with GI on, and the tint
// collapses with GI off (direct light only).
//   node scripts/cornell-box-check.mjs [--out cornell-box-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'cornell-box-check.json';
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };
const server = createServer((req, res) => {
  const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '')));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// Mean RGB of a fractional region of a sample() readback.
function regionMean(sample, x0, x1, y0, y1) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = Math.floor(sample.h * y0); y < Math.floor(sample.h * y1); y++)
    for (let x = Math.floor(sample.w * x0); x < Math.floor(sample.w * x1); x++) {
      const i = (y * sample.w + x) * 4;
      r += sample.px[i]; g += sample.px[i + 1]; b += sample.px[i + 2]; n++;
    }
  return n ? [r / n, g / n, b / n].map(v => +v.toFixed(1)) : [0, 0, 0];
}

async function runLane(browser, query, profile) {
  const entry = { query, ok: false, failures: [], lumen: null, cornell: null, pixels: null };
  const page = await browser.newPage();
  try {
    await page.goto(`${base}/apps/web/cornell-box-demo.html?${query}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction((n) => (window.__lumenFrame ?? 0) >= n || Boolean(window.__lumen?.initError),
      { timeout: profile === 'webgpu' ? webgpuTimeoutMs : timeoutMs }, minFrames);
    entry.lumen = await page.evaluate(() => window.__lumen);
    entry.cornell = await page.evaluate(() => window.__lumenCornell ?? null);
    const L = entry.lumen || {};
    if (L.initError) entry.failures.push(`initError: ${L.glError}`);
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls !== 8) entry.failures.push(`drawCalls=${L.drawCalls} != 8`);
    if (L.triangles !== 96) entry.failures.push(`triangles=${L.triangles} != 96`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.gi !== true) entry.failures.push('gi flag not set');
    const C = entry.cornell;
    if (!C) entry.failures.push('__lumenCornell missing');
    else {
      if (!(C.nearRed[0] > C.nearRed[1] * 1.25 && C.nearRed[0] > C.nearRed[2] * 1.25))
        entry.failures.push(`CPU nearRed not red: ${C.nearRed}`);
      if (!(C.nearGreen[1] > C.nearGreen[0] * 1.25 && C.nearGreen[1] > C.nearGreen[2] * 1.25))
        entry.failures.push(`CPU nearGreen not green: ${C.nearGreen}`);
      const tint = (v) => Math.max(...v) / Math.max(Math.min(...v), 1e-6);
      if (!(tint(C.centre) < tint(C.nearRed) && tint(C.centre) < tint(C.nearGreen)))
        entry.failures.push(`CPU centre not neutral: ${C.centre}`);
    }
    // Front-face geometry gate: the floor-strip pixel asserts above only
    // exercise top faces ([0,1,0]); a wrong +Z/-Z normal lit/shaded the
    // camera-facing faces wrongly while every pixel assert stayed green.
    // Assert the demo's exposed +Z/-Z face normals directly.
    const geoNormals = await page.evaluate(() => window.__lumenGeometryNormals ?? null);
    entry.geometryNormals = geoNormals;
    if (!geoNormals) entry.failures.push('__lumenGeometryNormals missing');
    else {
      if (JSON.stringify(geoNormals.front) !== '[0,0,1]') entry.failures.push(`front face normal ${geoNormals.front} != [0,0,1]`);
      if (JSON.stringify(geoNormals.back) !== '[0,0,-1]') entry.failures.push(`back face normal ${geoNormals.back} != [0,0,-1]`);
    }
    const sample = await page.evaluate(() => window.__lumenSample());
    // Floor strip: lower 13% of the frame, left/right of centre —
    // the floor near the back wall, where GI bleed shows against
    // the direct-only white of GI-off.
    const left = regionMean(sample, 0.30, 0.45, 0.85, 0.98);
    const right = regionMean(sample, 0.55, 0.70, 0.85, 0.98);
    entry.pixels = { left, right };
    if (L.giOn) {
      if (!(left[0] > left[1] + 3)) entry.failures.push(`pixel left floor not red-tinted: ${left}`);
      if (!(right[1] > right[0] + 3)) entry.failures.push(`pixel right floor not green-tinted: ${right}`);
    }
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
let giOn, giOff;
try {
  giOn = await runLane(webgl2, 'gi=1', 'webgl2');
  giOff = await runLane(webgl2, 'gi=0', 'webgl2');
} finally { await webgl2.close(); }
// GI-off must wash out the tint: both edge advantages shrink vs GI-on.
const offOk = giOn.pixels && giOff.pixels &&
  (giOff.pixels.left[0] - giOff.pixels.left[1]) < (giOn.pixels.left[0] - giOn.pixels.left[1]) - 3 &&
  (giOff.pixels.right[1] - giOff.pixels.right[0]) < (giOn.pixels.right[1] - giOn.pixels.right[0]) - 3;
if (!offOk) console.log('GI-off tint collapse: FAIL', { on: giOn.pixels, off: giOff.pixels });
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
let wgp;
try { wgp = await runLane(webgpu, 'api=webgpu&sample=1&gi=1', 'webgpu'); } finally { await webgpu.close(); server.close(); }
const record = { when: new Date().toISOString(), url: `${base}/apps/web/cornell-box-demo.html`, webgl2GiOn: giOn, webgl2GiOff: giOff, giOffTintCollapse: Boolean(offOk), webgpu: wgp, ok: giOn.ok && giOff.ok && Boolean(offOk) && wgp.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
