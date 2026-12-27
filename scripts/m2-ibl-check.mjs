#!/usr/bin/env node
// M2 gate check (#141/#142, #149): the visual gate's M2 addition. Drives
// apps/web/m2-ibl-demo.html (separate page; the M1 demo is locked)
// headlessly on the WebGL2/SwiftShader lane, twice — ?rough=0.05
// (glossy) and ?rough=0.9 (rough) — and asserts the frames differ,
// proving the fragment shader's textureLod roughness LOD selects
// different mips of the in-page prefiltered chain. Also asserts the
// __lumen contract (frame>=30, drawCalls==1, triangles==12, glError
// null, mipLevels==5) and a non-background pixel mean on both runs.
// #149 adds the WebGPU (SwiftShader) lane via ?api=webgpu (same
// roughness pair, __lumenSample copyTextureToBuffer readback) and a
// 6-face straight-on check via ?face= on WebGL2: each face's centre
// region must carry its flat-colour signature and +Y must outshine -Y.
//   node scripts/m2-ibl-check.mjs [--out m2-ibl-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'm2-ibl-check.json';
const minFrames = 30, timeoutMs = 30000;
// WebGPU (Dawn/Vulkan) first cold init in CI takes >30s (adapter +
// device + pipeline compile); the second load in the same browser is
// warm and passes in seconds. Give the WebGPU wait room and warm the
// adapter before the first (glossy) leg instead of timing it out.
const webgpuTimeoutMs = 120000;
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

async function run(browser, rough) {
  const page = await browser.newPage();
  const entry = { rough, ok: false, failures: [], lumen: null, meanLum: null };
  try {
    await page.goto(`${base}/apps/web/m2-ibl-demo.html?rough=${rough}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction((n) => window.__lumenFrame >= n, { timeout: timeoutMs }, minFrames);
    entry.lumen = await page.evaluate(() => window.__lumen);
    const L = entry.lumen || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls !== 1) entry.failures.push(`drawCalls=${L.drawCalls} != 1`);
    if (L.triangles !== 12) entry.failures.push(`triangles=${L.triangles} != 12`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.mipLevels !== 5) entry.failures.push(`mipLevels=${L.mipLevels} != 5`);
    if (L.roughness !== rough) entry.failures.push(`roughness=${L.roughness} != ${rough}`);
    const stats = await page.evaluate(() => {
      const canvas = document.querySelector('#gl');
      const gl = canvas.getContext('webgl2');
      const px = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // Average only cube pixels (clear color is exactly 5,10,31): the
      // center window is mostly background, which dilutes the LOD delta.
      let sum = 0, n = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i] === 5 && px[i + 1] === 10 && px[i + 2] === 31) continue;
        sum += (px[i] + px[i + 1] + px[i + 2]) / 3; n++;
      }
      return { meanLum: n ? sum / n / 255 : 0, cubePixels: n };
    });
    entry.meanLum = +stats.meanLum.toFixed(4);
    if (!(entry.meanLum > 0.02)) entry.failures.push(`meanLum=${entry.meanLum} <= 0.02 (background only?)`);
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

async function runWebGPU(browser, rough) {
  const page = await browser.newPage();
  const entry = { rough, ok: false, failures: [], lumen: null, meanLum: null };
  try {
    await page.goto(`${base}/apps/web/m2-ibl-demo.html?api=webgpu&rough=${rough}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    // Fail fast on a dead lane: demo sets __lumen.initError instead of
    // ever incrementing __lumenFrame when async init throws. Cold
    // first-load init gets the longer WebGPU budget.
    await page.waitForFunction((n) => (window.__lumenFrame ?? 0) >= n || Boolean(window.__lumen?.initError), { timeout: webgpuTimeoutMs }, minFrames);
    entry.lumen = await page.evaluate(() => window.__lumen);
    const L = entry.lumen || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls !== 1) entry.failures.push(`drawCalls=${L.drawCalls} != 1`);
    if (L.triangles !== 12) entry.failures.push(`triangles=${L.triangles} != 12`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.mipLevels !== 5) entry.failures.push(`mipLevels=${L.mipLevels} != 5`);
    if (L.roughness !== rough) entry.failures.push(`roughness=${L.roughness} != ${rough}`);
    if (!L.initError) {
    const sample = await page.evaluate(() => window.__lumenSample());
    let sum = 0, n = 0;
    for (let i = 0; i < sample.px.length; i += 4) {
      if (sample.px[i] === 5 && sample.px[i + 1] === 10 && sample.px[i + 2] === 31) continue;
      sum += (sample.px[i] + sample.px[i + 1] + sample.px[i + 2]) / 3; n++;
    }
    entry.meanLum = +(n ? sum / n / 255 : 0).toFixed(4);
    if (!(entry.meanLum > 0.02)) entry.failures.push(`meanLum=${entry.meanLum} <= 0.02 (background only?)`);
    }
  } catch (e) {
    // Surface init stage / last __lumen so a slow-but-alive init reads
    // differently from a dead one in the JSON record.
    try {
      const diag = await page.evaluate(() => ({ init: window.__lumenInit ?? null, lumen: window.__lumen ?? null, renderErr: window.__renderErr ?? null }));
      entry.failures.push(`exception: ${e.message} init=${diag.init} lumen=${JSON.stringify(diag.lumen)} renderErr=${diag.renderErr}`);
    } catch { entry.failures.push(`exception: ${e.message}`); }
  }
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

// Throwaway adapter/device warm-up on a blank page: first cold
// requestAdapter/requestDevice absorbs the Dawn/Vulkan ICD cost, so
// the glossy leg (first real load) starts warm like the rough leg did.
async function warmWebGPU(browser) {
  const page = await browser.newPage();
  try {
    await page.evaluate(async () => {
      if (!navigator.gpu) return;
      const adapter = await navigator.gpu.requestAdapter();
      const device = await adapter?.requestDevice();
      device?.destroy();
    });
  } catch (e) { console.log(`webgpu warmup: ${e.message}`); }
  await page.close();
}

// 6-face straight-on check (WebGL2): centre-region mean RGB per face.
const FACE_COLORS = {
  '+Z': [1, 0, 0], '-Z': [0, 1, 0], '+X': [0, 0, 1],
  '-X': [1, 1, 0], '+Y': [1, 0, 1], '-Y': [0, 1, 1],
};
async function runFaces(browser) {
  const faces = {};
  let ok = true;
  for (const name of Object.keys(FACE_COLORS)) {
    const page = await browser.newPage();
    const entry = { face: name, ok: false, failures: [], meanRGB: null, signature: null };
    try {
      await page.goto(`${base}/apps/web/m2-ibl-demo.html?face=${encodeURIComponent(name)}&rough=0.9`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      await page.waitForFunction((n) => window.__lumenFrame >= n, { timeout: timeoutMs }, minFrames);
      const L = await page.evaluate(() => window.__lumen);
      if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
      const sample = await page.evaluate(() => window.__lumenSample());
      // Centre 20% box: straight-on face fills the frame, so this is face-only.
      const x0 = Math.floor(sample.w * 0.4), x1 = Math.floor(sample.w * 0.6);
      const y0 = Math.floor(sample.h * 0.4), y1 = Math.floor(sample.h * 0.6);
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * sample.w + x) * 4;
        r += sample.px[i]; g += sample.px[i + 1]; b += sample.px[i + 2]; n++;
      }
      const mean = [r / n, g / n, b / n];
      entry.meanRGB = mean.map(v => +v.toFixed(1));
      const on = FACE_COLORS[name].map((v, idx) => v ? mean[idx] : null).filter(v => v !== null);
      const off = FACE_COLORS[name].map((v, idx) => v ? null : mean[idx]).filter(v => v !== null);
      entry.signature = FACE_COLORS[name].map(v => v ? 1 : 0).join('');
      if (Math.min(...on) <= 1.25 * Math.max(...off))
        entry.failures.push(`signature mismatch: on=${on.map(v => v.toFixed(1))} off=${off.map(v => v.toFixed(1))}`);
      if (mean[0] + mean[1] + mean[2] <= 30) entry.failures.push(`centre too dark: ${entry.meanRGB}`);
    } catch (e) { entry.failures.push(`exception: ${e.message}`); }
    await page.close();
    entry.ok = entry.failures.length === 0;
    faces[name] = entry;
    ok &&= entry.ok;
    console.log(`${name} ${entry.ok ? 'PASS' : 'FAIL'} meanRGB=${JSON.stringify(entry.meanRGB)} ${entry.failures.join('; ')}`);
  }
  const up = faces['+Y']?.meanRGB, down = faces['-Y']?.meanRGB;
  const upLum = up ? (up[0] + up[1] + up[2]) / 3 : 0;
  const downLum = down ? (down[0] + down[1] + down[2]) / 3 : 0;
  const contrast = upLum - downLum;
  const contrastOk = contrast >= 12; // +Y top-lit vs -Y floor-lit, roughness 0.9
  console.log(`+Y/-Y contrast: ${contrast.toFixed(1)} (need >= 12) ${contrastOk ? 'PASS' : 'FAIL'}`);
  ok &&= contrastOk;
  return { faces, contrast: +contrast.toFixed(1), contrastOk, ok };
}

let glossy, rough, wgGlossy, wgRough, faceResults;
const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
try {
  glossy = await run(webgl2, 0.05);
  rough = await run(webgl2, 0.9);
  faceResults = await runFaces(webgl2);
} finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
try {
  await warmWebGPU(webgpu);
  wgGlossy = await runWebGPU(webgpu, 0.05);
  wgRough = await runWebGPU(webgpu, 0.9);
} finally { await webgpu.close(); server.close(); }
const delta = glossy.meanLum != null && rough.meanLum != null
  ? Math.abs(glossy.meanLum - rough.meanLum) : null;
const lodOk = delta !== null && delta > 0.03;
const wgDelta = wgGlossy.meanLum != null && wgRough.meanLum != null
  ? Math.abs(wgGlossy.meanLum - wgRough.meanLum) : null;
const wgLodOk = wgDelta !== null && wgDelta > 0.03;
const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-ibl-demo.html`,
  glossy, rough, lodDelta: delta, lodOk,
  webgpu: { glossy: wgGlossy, rough: wgRough, lodDelta: wgDelta, lodOk: wgLodOk },
  faces: faceResults,
  ok: glossy.ok && rough.ok && lodOk && wgGlossy.ok && wgRough.ok && wgLodOk && faceResults.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
