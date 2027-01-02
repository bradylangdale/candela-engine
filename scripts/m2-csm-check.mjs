#!/usr/bin/env node
// #410: CSM cascade far-plane pixel gate — discriminating capture.
// Root cause: cascade VPs used far = splits[ci+1] (camera splits);
// the ground quad's light-depth corners (8.61/12.49) sat beyond
// cascade 2's far (8.391), so Dawn/SwiftShader far-clip interpolation
// stored depth ~0.06 below the receiver depth and all four PCF taps
// read the ground as self-shadowed (WebGPU only). Fix: far =
// splits[ci+1] + CSM_HALF, bias denominator follows the extended
// range (apps/web/m2-demo.html).
// Gate: the false patch lived in the ground strip right of the cube,
// sample-space rows 224-303, x 160-400 (480x480 default canvas).
// Pre-fix WebGPU vs WebGL2 there: mean |lum diff| 10.40, 2306/19200
// pixels > 20 apart (rows 256-271: mean 21.68, 1148/3840). Post-fix:
// mean 2.97, 142/19200. Thresholds sit 2x above post-fix and 3.5x
// below pre-fix. A second assertion keeps the legit cube shadow
// alive: lum<60 pixels in the same strip >= 1000 on BOTH lanes
// (post-fix ~7700 each) — the fix must not erase real shadow.
//   node scripts/m2-csm-check.mjs [--out m2-csm-check.json]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'm2-csm-check.json');
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
const REGION = { y0: 224, y1: 303, x0: 160, x1: 400 }; // false-patch strip
const PARITY_MEAN_MAX = 5, PARITY_BIG_MAX = 300, SHADOW_MIN = 1000;

const served = await serveRepo();
const base = served.base;

const SAMPLE_W = 480;
const lumAt = (px, x, y) => {
  const i = (y * SAMPLE_W + x) * 4;
  return 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
};

async function runLane(browser, api, timeout) {
  const entry = { api, ok: false, failures: [], candela: null, sample: null };
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  try {
    await page.goto(`${base}/apps/web/m2-demo.html${api === 'webgpu' ? '?api=webgpu&sample=1' : ''}`,
      { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError),
      { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    const expectDraws = api === 'webgpu' ? 15 : 14;
    if (L.drawCalls !== expectDraws) entry.failures.push(`drawCalls=${L.drawCalls} != ${expectDraws}`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.csm !== true) entry.failures.push('csm flag not set');
    const sample = await page.evaluate(() => window.__candelaSample());
    if (sample.w !== 480 || sample.h !== 480)
      entry.failures.push(`sample ${sample.w}x${sample.h} != 480x480 (REGION is sample-space)`);
    entry._px = sample.px;
    let shadow = 0;
    for (let y = REGION.y0; y <= REGION.y1; y++)
      for (let x = REGION.x0; x < REGION.x1; x++)
        if (lumAt(sample.px, x, y) < 60) shadow++;
    entry.shadowPixels = shadow;
    if (shadow < SHADOW_MIN)
      entry.failures.push(`shadowPixels=${shadow} < ${SHADOW_MIN} (real cube shadow erased?)`);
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

const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-demo.html`, webgl2: wg, webgpu: wgp, ok: false };
if (wg._px && wgp._px) {
  let big = 0, sum = 0, n = 0;
  for (let y = REGION.y0; y <= REGION.y1; y++)
    for (let x = REGION.x0; x < REGION.x1; x++) {
      const d = Math.abs(lumAt(wg._px, x, y) - lumAt(wgp._px, x, y));
      sum += d; n++; if (d > 20) big++;
    }
  record.parity = { region: REGION, meanDiff: +(sum / n).toFixed(2), pixelsDiffGt20: big, total: n };
  if (record.parity.meanDiff > PARITY_MEAN_MAX)
    wgp.failures.push(`parity meanDiff=${record.parity.meanDiff} > ${PARITY_MEAN_MAX} (false cascade-2 patch?)`);
  if (big > PARITY_BIG_MAX)
    wgp.failures.push(`parity pixelsDiff>20=${big} > ${PARITY_BIG_MAX} (false cascade-2 patch?)`);
  wgp.ok = wgp.failures.length === 0;
}
record.ok = wg.ok && wgp.ok;
delete wg._px; delete wgp._px;
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
