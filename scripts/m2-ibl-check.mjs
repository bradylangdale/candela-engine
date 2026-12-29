#!/usr/bin/env node
// M2 gate check (#141/#142, #149): the visual gate's M2 addition. Drives
// apps/web/m2-ibl-demo.html (separate page; the M1 demo is locked)
// headlessly on the WebGL2/SwiftShader lane, twice — ?rough=0.05
// (glossy) and ?rough=0.9 (rough) — and asserts the frames differ,
// proving the fragment shader's textureLod roughness LOD selects
// different mips of the in-page prefiltered chain. Also asserts the
// __candela contract (frame>=30, drawCalls==1, triangles==12, glError
// null, mipLevels==5) and a non-background pixel mean on both runs.
// #149 adds the WebGPU (SwiftShader) lane via ?api=webgpu (same
// roughness pair, __candelaSample copyTextureToBuffer readback) and a
// 6-face straight-on check via ?face= on WebGL2: each face's centre
// region must carry its flat-colour signature and +Y must outshine -Y.
//   node scripts/m2-ibl-check.mjs [--out m2-ibl-check.json]
import { createServer } from 'node:http';
import { inflateSync } from 'node:zlib';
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
  const entry = { rough, ok: false, failures: [], candela: null, meanLum: null };
  try {
    await page.goto(`${base}/apps/web/m2-ibl-demo.html?rough=${rough}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction((n) => window.__candelaFrame >= n, { timeout: timeoutMs }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    const L = entry.candela || {};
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

// Minimal PNG decoder for page.screenshot clips (color type 6 RGBA
// or 2 RGB, all five filters) — enough to prove the presented canvas
// is not blank without a PNG library dependency.
function decodePng(buf) {
  let off = 8, w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  if (bitDepth !== 8 || !(colorType === 6 || colorType === 2))
    throw new Error(`unsupported PNG bitDepth=${bitDepth} colorType=${colorType}`);
  const channels = colorType === 6 ? 4 : 3, stride = w * channels;
  const raw = inflateSync(Buffer.concat(idat));
  const px = new Uint8Array(w * h * 4);
  let rp = 0;
  let prevRow = null;
  for (let y = 0; y < h; y++) {
    const filter = raw[rp++], row = raw.subarray(rp, rp + stride); rp += stride;
    const curRow = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? curRow[i - channels] : 0;
      const up = prevRow ? prevRow[i] : 0;
      const upLeft = prevRow && i >= channels ? prevRow[i - channels] : 0;
      let recon;
      switch (filter) {
        case 0: recon = row[i]; break;
        case 1: recon = row[i] + left; break;
        case 2: recon = row[i] + up; break;
        case 3: recon = row[i] + ((left + up) >> 1); break;
        case 4: {
          const p = left + up - upLeft, pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
          recon = row[i] + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default: throw new Error(`PNG filter ${filter}`);
      }
      curRow[i] = recon & 0xff;
    }
    for (let x = 0; x < w; x++) {
      px.set(curRow.subarray(x * channels, (x + 1) * channels), y * w * 4 + x * 4);
      if (channels === 3) px[y * w * 4 + x * 4 + 3] = 255;
    }
    prevRow = curRow;
  }
  return { w, h, px };
}

// Presented-canvas pass on the surface-enabled 'webgpu' profile
// (SwiftShader ANGLE). The webgpu-vulkan profile sets
// --disable-vulkan-surface, so its compositor canvas is solid
// white regardless of rendering — the presented check must run
// where the surface actually flushes. Same order as runWebGPU:
// No sample() unlock — this leg proves the visitor path presents.
async function runPresented(browser, rough) {
  const first = await runPresentedOnce(browser, rough);
  // A cold SwiftShader enumeration can still miss the first load even
  // after a warmup that never landed (CI: warmup 32 attempts, then
  // glossy initError `no adapter`). One fresh page gives the GPU
  // process a second chance before declaring the leg dead.
  if (first.failures.some((f) => f.includes('glError=no adapter'))) {
    console.log(`presented rough=${rough}: retrying once after no-adapter init`);
    const second = await runPresentedOnce(browser, rough);
    if (second.ok) return second;
    second.failures.push(`first attempt: ${first.failures.join('; ')}`);
    return second;
  }
  return first;
}

async function runPresentedOnce(browser, rough) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 1000 });
  const entry = { rough, ok: false, failures: [], presentedMeanLum: null };
  try {
    await page.goto(`${base}/apps/web/m2-ibl-demo.html?api=webgpu&rough=${rough}`, { waitUntil: 'domcontentloaded', timeout: webgpuTimeoutMs });
    await page.waitForFunction(() => (window.__candela?.frame ?? 0) >= 30 || Boolean(window.__candela?.initError), { timeout: webgpuTimeoutMs });
    const L = await page.evaluate(() => window.__candela);
    if (L?.initError) entry.failures.push(`initError: ${L.initError} glError=${L.glError ?? null} init=${L.init ?? 'adapter'} api=${L.api ?? 'webgpu'}`);
    else {
      // No __candelaSample() unlock: presentation must flow from the
      // first frame on the visitor path (no ?sample=1 deferral).
      try {
        await page.waitForFunction(() => (window.__candela?.presentCount ?? 0) >= 5, { timeout: 10000 });
      } catch { entry.failures.push('presentCount never reached 5 without sample()'); }
      const L2 = await page.evaluate(() => window.__candela);
      if (L2?.presented !== true) entry.failures.push(`presented=${L2?.presented} without sample()`);
      const rect = await page.evaluate(() => {
        const r = document.querySelector('#gl').getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      const shot = await page.screenshot({ type: 'png', clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } });
      const presented = decodePng(Buffer.from(shot));
      let psum = 0, pn = 0;
      for (let i = 0; i < presented.px.length; i += 4) {
        if (presented.px[i] === 5 && presented.px[i + 1] === 10 && presented.px[i + 2] === 31) continue;
        psum += (presented.px[i] + presented.px[i + 1] + presented.px[i + 2]) / 3; pn++;
      }
      entry.presentedMeanLum = +(pn ? psum / pn / 255 : 0).toFixed(4);
      if (!(entry.presentedMeanLum > 0.02)) entry.failures.push(`presentedMeanLum=${entry.presentedMeanLum} <= 0.02 (presented canvas blank?)`);
    }
  } catch (e) { entry.failures.push(`run: ${e.message}`); }
  entry.ok = entry.failures.length === 0;
  await page.close().catch(() => {});
  return entry;
}

async function runWebGPU(browser, rough) {
  const page = await browser.newPage();
  // Taller than the 480px canvas + page chrome so the presented
  // screenshot clip is fully in-viewport (default 800x600 clips it).
  await page.setViewport({ width: 1000, height: 1000 });
  const entry = { rough, ok: false, failures: [], candela: null, meanLum: null, presentedMeanLum: null };
  try {
    await page.goto(`${base}/apps/web/m2-ibl-demo.html?api=webgpu&sample=1&rough=${rough}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    // Fail fast on a dead lane: demo sets __candela.initError instead of
    // ever incrementing __candelaFrame when async init throws. Cold
    // first-load init gets the longer WebGPU budget.
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout: webgpuTimeoutMs }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls !== 1) entry.failures.push(`drawCalls=${L.drawCalls} != 1`);
    if (L.triangles !== 12) entry.failures.push(`triangles=${L.triangles} != 12`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.mipLevels !== 5) entry.failures.push(`mipLevels=${L.mipLevels} != 5`);
    if (L.roughness !== rough) entry.failures.push(`roughness=${L.roughness} != ${rough}`);
    if (!L.initError) {
    const sample = await page.evaluate(() => window.__candelaSample());
    let sum = 0, n = 0;
    for (let i = 0; i < sample.px.length; i += 4) {
      if (sample.px[i] === 5 && sample.px[i + 1] === 10 && sample.px[i + 2] === 31) continue;
      sum += (sample.px[i] + sample.px[i + 1] + sample.px[i + 2]) / 3; n++;
    }
    entry.meanLum = +(n ? sum / n / 255 : 0).toFixed(4);
    if (!(entry.meanLum > 0.02)) entry.failures.push(`meanLum=${entry.meanLum} <= 0.02 (background only?)`);
    // Presentation flows only after the first sample() (Dawn
    // getCurrentTexture() poisons later mapAsync), so wait for
    // presents, then re-read __candela.
    try {
      await page.waitForFunction(() => (window.__candela?.presentCount ?? 0) >= 5, { timeout: 10000 });
    } catch { entry.failures.push('presentCount never reached 5 after sample()'); }
    const L2 = await page.evaluate(() => window.__candela);
    if (L2?.presented !== true) entry.failures.push(`presented=${L2?.presented} after sample() (frameTex-only render — swapchain never presented)`);
    if (!((L2?.presentCount ?? 0) >= 5)) entry.failures.push(`presentCount=${L2?.presentCount} < 5 after sample()`);
    // Pixel-level presented proof lives in runPresented() on the
    // surface-enabled 'webgpu' profile — webgpu-vulkan sets
    // --disable-vulkan-surface, so this profile's compositor
    // canvas is solid white regardless of rendering.
    }
  } catch (e) {
    // Surface init stage / last __candela so a slow-but-alive init reads
    // differently from a dead one in the JSON record.
    try {
      const diag = await page.evaluate(() => ({ init: window.__candelaInit ?? null, candela: window.__candela ?? null, renderErr: window.__renderErr ?? null }));
      entry.failures.push(`exception: ${e.message} init=${diag.init} candela=${JSON.stringify(diag.candela)} renderErr=${diag.renderErr}`);
    } catch { entry.failures.push(`exception: ${e.message}`); }
  }
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

// Throwaway adapter/device warm-up on a blank page: first cold
// requestAdapter/requestDevice absorbs the Dawn/Vulkan ICD cost, so
// the glossy leg (first real load) starts warm like the rough leg did.
// The warm page (and its device) stays open until the glossy leg
// finishes — destroying the device on page close was the suspect for
// the cold first load. The result is asserted and logged, not
// swallowed: a silent no-op warm-up reads the same as a warm one.
async function warmWebGPU(browser, baseUrl) {
  const page = await browser.newPage();
  // navigator.gpu is gated to secure contexts: about:blank/data: have
  // no GPU at all (verified — g:false), so warm on a same-origin http
  // page, not a blank one.
  await page.goto(`${baseUrl}/apps/web/warmup.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  try {
    await page.evaluate(async () => {
      const result = { adapter: false, device: false, attempts: 0, error: null };
      if (!navigator.gpu) { window.__warm = result; return; }
      // Cold SwiftShader/Dawn enumeration returned null on all 3
      // attempts (500ms apart) in CI, leaving the glossy leg cold.
      // Retry until a 60s deadline with capped backoff, and retry
      // requestDevice failures too instead of bailing on first throw.
      const deadline = Date.now() + 60000;
      let delay = 500;
      while (!result.adapter && Date.now() < deadline) {
        result.attempts++;
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (!adapter) {
            if (Date.now() < deadline) await new Promise((r) => setTimeout(r, Math.min(delay, 2000)));
            delay *= 2;
            continue;
          }
          result.adapter = true;
          const device = await adapter.requestDevice();
          result.device = Boolean(device);
          // Keep the device alive: no destroy() here — caller closes
          // the page after the glossy leg.
          result.deviceDesc = device ? { adapterDesc: adapter?.info?.device ?? null } : null;
          if (!device) { result.adapter = false; result.error = 'requestDevice returned null'; continue; }
        } catch (e) {
          result.error = String(e?.message ?? e);
          if (Date.now() < deadline) await new Promise((r) => setTimeout(r, Math.min(delay, 2000)));
          delay *= 2;
        }
      }
      window.__warm = result;
    });
    const warm = await page.evaluate(() => window.__warm ?? null);
    const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);
    console.log(`webgpu warmup: ${JSON.stringify(warm)} ua=${ua}`);
    if (!warm?.adapter || !warm?.device) {
      console.log('webgpu warmup: NO adapter/device — glossy leg starts cold');
    }
  } catch (e) { console.log(`webgpu warmup: ${e.message}`); }
  return page;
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
      await page.waitForFunction((n) => window.__candelaFrame >= n, { timeout: timeoutMs }, minFrames);
      const L = await page.evaluate(() => window.__candela);
      if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
      const sample = await page.evaluate(() => window.__candelaSample());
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

let glossy, rough, wgGlossy, wgRough, faceResults, presentedGlossy, presentedRough;
const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
try {
  glossy = await run(webgl2, 0.05);
  rough = await run(webgl2, 0.9);
  faceResults = await runFaces(webgl2);
} finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
let warmPage;
try {
  warmPage = await warmWebGPU(webgpu, base);
  try {
    wgGlossy = await runWebGPU(webgpu, 0.05);
  } finally { await warmPage.close(); }
  wgRough = await runWebGPU(webgpu, 0.9);
} finally { await webgpu.close(); }
// Surface-enabled presented pass (separate browser — surface state
// is per-launch, not per-page).
const webgpuSurface = await puppeteer.launch(launchOptions('webgpu'));
let surfaceWarmPage;
try {
  // Cold first requestAdapter/requestDevice on the surface profile
  // throws in the demo (initError, init=adapter) on CI before the
  // first presented leg — same cold-start the Vulkan lane warms up
  // for. Keep the warm device alive through the first (glossy) leg,
  // like the Vulkan lane; the rough leg is the second, warm load.
  surfaceWarmPage = await warmWebGPU(webgpuSurface, base);
  try {
    presentedGlossy = await runPresented(webgpuSurface, 0.05);
  } finally { await surfaceWarmPage.close(); }
  presentedRough = await runPresented(webgpuSurface, 0.9);
} finally { await webgpuSurface.close(); server.close(); }
const delta = glossy.meanLum != null && rough.meanLum != null
  ? Math.abs(glossy.meanLum - rough.meanLum) : null;
const lodOk = delta !== null && delta > 0.03;
const wgDelta = wgGlossy.meanLum != null && wgRough.meanLum != null
  ? Math.abs(wgGlossy.meanLum - wgRough.meanLum) : null;
const wgLodOk = wgDelta !== null && wgDelta > 0.03;
const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-ibl-demo.html`,
  glossy, rough, lodDelta: delta, lodOk,
  webgpu: { glossy: wgGlossy, rough: wgRough, lodDelta: wgDelta, lodOk: wgLodOk },
  presented: { glossy: presentedGlossy, rough: presentedRough },
  faces: faceResults,
  ok: glossy.ok && rough.ok && lodOk && wgGlossy.ok && wgRough.ok && wgLodOk && faceResults.ok && presentedGlossy.ok && presentedRough.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
