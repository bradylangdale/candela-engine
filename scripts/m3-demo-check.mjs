#!/usr/bin/env node
// M3 Demo headless proof (#169): drives apps/web/physics-demo.html on the
// WebGL2/SwiftShader lane and the WebGPU/SwiftShader-Vulkan lane.
// Asserts the __candela contract (frame>=30, drawCalls<100, segments>0,
// stepCount>0, bodyCount>=6, jointCount>=1, eventCount>0, glError null,
// fps reported) and that a sample readback contains non-background colour.
//   node scripts/m3-demo-check.mjs [--out m3-demo-check.json]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo, waitForFrames } from './harness.mjs';

const out = opt('out', 'm3-demo-check.json');
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
// #254 batch 2: shared harness server (serveRepo is exact-file only,
// GitHub Pages parity — no extensionless `.js`/`/index.js` fallback,
// #187: the old fallback masked vendored Rapier's extensionless
// imports in CI while Pages 404'd them).
const served = await serveRepo();
const base = served.base;

async function runLane(browser, api, timeout) {
  const entry = { api, ok: false, failures: [], lumen: null, sample: null };
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  try {
    await page.goto(`${base}/apps/web/physics-demo.html${api === 'webgpu' ? '?api=webgpu&sample=1' : ''}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candela?.frame ?? 0) >= n && (window.__candela?.eventCount ?? 0) > 0, { timeout }, minFrames);
    entry.lumen = await page.evaluate(() => window.__candela);
    const L = entry.lumen || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls >= 100) entry.failures.push(`drawCalls=${L.drawCalls} >= 100`);
    if (!(L.segments > 0)) entry.failures.push(`segments=${L.segments}`);
    if (!(L.stepCount > 0)) entry.failures.push(`stepCount=${L.stepCount}`);
    if (L.bodyCount < 6) entry.failures.push(`bodyCount=${L.bodyCount} < 6`);
    if (L.jointCount < 1) entry.failures.push(`jointCount=${L.jointCount} < 1`);
    if (!(L.eventCount > 0)) entry.failures.push(`eventCount=${L.eventCount}`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (!Number.isFinite(L.fps)) entry.failures.push(`fps=${L.fps}`);
    if (L.initError) entry.failures.push(`initError=${L.initError}`);
    // Let a frame present before sampling (was fixed 500ms sleep).
    await waitForFrames(page, 3, timeout);
    // Use __candelaSample on both lanes: an element screenshot of the
    // WebGPU canvas comes back white (bright trap — white counts as
    // bright), while the readback proves debug lines actually drew.
    const sample = await page.evaluate(() => window.__candelaSample());
    entry.sample = { w: sample.w, h: sample.h, pixels: Math.floor(sample.px.length / 4) };
    let bright = 0;
    for (let i = 0; i < sample.px.length; i += 4)
      if (sample.px[i] > 40 || sample.px[i + 1] > 40 || sample.px[i + 2] > 40) bright++;
    entry.sample.brightPixels = bright;
    if (bright < 20) entry.failures.push(`bright pixels=${bright} < 20 (debug lines not rendering?)`);
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  if (pageErrors.length) entry.failures.push(`pageerror: ${pageErrors.join('; ')}`);
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2', process.env.CHROME_PATH));
let wg;
try { wg = await runLane(webgl2, 'webgl2', timeoutMs); } finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan', process.env.CHROME_PATH));
let wgp;
try { wgp = await runLane(webgpu, 'webgpu', webgpuTimeoutMs); } finally { await webgpu.close(); await served.close(); }
const record = { when: new Date().toISOString(), url: `${base}/apps/web/physics-demo.html`, webgl2: wg, webgpu: wgp, ok: wg.ok && wgp.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
