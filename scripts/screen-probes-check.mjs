#!/usr/bin/env node
// #402 headless proof: drives apps/web/screen-probes-demo.html on the
// WebGL2/SwiftShader lane with ?probes=on vs ?probes=off on the same
// camera (centre-mean pixel delta proves the probe feeds the frame),
// the WebGPU/SwiftShader lane (?api=webgpu, on and off), and a
// WebGL2 flat-sky load. Asserts the __candela contract, the
// octahedral cache contract (__candelaScreenProbes: one budgeted
// retrace, sky up > down on the gradient sky, up == down on the flat
// sky), and that the flat-sky load re-traces exactly once.
//   node scripts/screen-probes-check.mjs [--out screen-probes-check.json]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'screen-probes-check.json');
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
const served = await serveRepo();
const base = served.base;

async function loadEntry(browser, url, timeout = timeoutMs) {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  const entry = { ok: false, failures: [], candela: null, screenProbes: null, glossy: null, meanRGB: null };
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    entry.screenProbes = await page.evaluate(() => window.__candelaScreenProbes ?? null);
    entry.glossy = await page.evaluate(() => window.__candelaGlossy ?? null);
    const L = entry.candela || {};
    if (L.initError) entry.failures.push(`initError: ${L.glError ?? '?'}`);
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls !== 1) entry.failures.push(`drawCalls=${L.drawCalls} != 1`);
    if (L.triangles !== 12) entry.failures.push(`triangles=${L.triangles} != 12`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    const sp = entry.screenProbes;
    if (!sp) entry.failures.push('__candelaScreenProbes missing');
    else {
      if (sp.retraces !== 1) entry.failures.push(`retraces=${sp.retraces} != 1 (budgeted, once per load)`);
      if (sp.probeCount !== 1) entry.failures.push(`probeCount=${sp.probeCount} != 1`);
      if (sp.sky === 'gradient' && !(sp.up[2] > sp.down[2])) entry.failures.push(`up ${sp.up} not sky-weighted vs down ${sp.down}`);
      if (sp.sky === 'flat' && Math.abs(sp.up[2] - sp.down[2]) > 0.001) entry.failures.push(`flat sky up ${sp.up} != down ${sp.down}`);
    }
    if (!L.initError) {
      const sample = await page.evaluate(() => window.__candelaSample());
      const x0 = Math.floor(sample.w * 0.4), x1 = Math.floor(sample.w * 0.6);
      const y0 = Math.floor(sample.h * 0.4), y1 = Math.floor(sample.h * 0.6);
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * sample.w + x) * 4;
        r += sample.px[i]; g += sample.px[i + 1]; b += sample.px[i + 2]; n++;
      }
      entry.meanRGB = [r / n, g / n, b / n].map(v => +v.toFixed(1));
      if (entry.meanRGB[0] + entry.meanRGB[1] + entry.meanRGB[2] <= 30)
        entry.failures.push(`centre too dark: ${entry.meanRGB}`);
    }
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  if (pageErrors.length) entry.failures.push(`pageerror: ${pageErrors.join('; ')}`);
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
let on, off, flat, glossySharp, glossyRough, glossyOff;
try {
  on = await loadEntry(webgl2, `${base}/apps/web/screen-probes-demo.html?sample=1`);
  off = await loadEntry(webgl2, `${base}/apps/web/screen-probes-demo.html?probes=off&sample=1`);
  flat = await loadEntry(webgl2, `${base}/apps/web/screen-probes-demo.html?sky=flat&sample=1`);
  glossySharp = await loadEntry(webgl2, `${base}/apps/web/screen-probes-demo.html?glossy=on&rough=0.1&sample=1`);
  glossyRough = await loadEntry(webgl2, `${base}/apps/web/screen-probes-demo.html?glossy=on&rough=0.9&sample=1`);
  glossyOff = await loadEntry(webgl2, `${base}/apps/web/screen-probes-demo.html?glossy=on&rough=0.1&probes=off&sample=1`);
} finally { await webgl2.close(); }
const lumOf = (e) => e?.meanRGB ? (e.meanRGB[0] + e.meanRGB[1] + e.meanRGB[2]) / 3 : 0;
// Glossy/SSR mip leg (#402): glossy rough 0.1 (sharp mip) vs rough
// 0.9 (blurred mip) on the same camera, and glossy vs probes=off
// (unlit — highlight only with probes on). WebGL2 lane only; the
// ibl chain is lane-shared, WebGPU parity rides the probes legs.
const glossyMipOk = (e) => e?.glossy?.mipLevels >= 2 && e?.glossy?.glossy === true && e?.candela?.mipLevels >= 2;
for (const [name, e] of [['sharp', glossySharp], ['rough', glossyRough]]) {
  if (e && !glossyMipOk(e)) { e.failures.push(`glossy mipLevels=${e.glossy?.mipLevels ?? '?'} (need >= 2, glossy=true)`); e.ok = false; }
}
const glossyLumDelta = Math.abs(lumOf(glossySharp) - lumOf(glossyRough));
const glossyProbeDelta = Math.abs(lumOf(glossySharp) - lumOf(glossyOff));
const glossyOk = glossyLumDelta >= 5 && glossyProbeDelta >= 5 && glossySharp?.ok && glossyRough?.ok && glossyOff?.ok;
console.log(`glossy rough 0.1 vs 0.9 centre-lum delta: ${glossyLumDelta.toFixed(1)} (need >= 5) ${glossyLumDelta >= 5 ? 'PASS' : 'FAIL'}`);
console.log(`glossy vs probes=off centre-lum delta: ${glossyProbeDelta.toFixed(1)} (need >= 5) ${glossyProbeDelta >= 5 ? 'PASS' : 'FAIL'}`);
const glossyRec = { sharp: glossySharp, rough: glossyRough, probesOff: glossyOff, mipDelta: +glossyLumDelta.toFixed(1), probeDelta: +glossyProbeDelta.toFixed(1), ok: Boolean(glossyOk) };
const delta = Math.abs(lumOf(on) - lumOf(off));
const deltaOk = delta >= 5;
console.log(`probes on/off centre-lum delta: ${delta.toFixed(1)} (need >= 5) ${deltaOk ? 'PASS' : 'FAIL'}`);
if (on.candela?.probes !== true) on.failures.push(`probes flag=${on.candela?.probes} != true`);
if (off.candela?.probes !== false) off.failures.push(`probes flag=${off.candela?.probes} != false`);
on.ok = on.ok && on.candela?.probes === true;
off.ok = off.ok && off.candela?.probes === false;
const wg = { on, off, delta: +delta.toFixed(1), deltaOk, ok: on.ok && off.ok && deltaOk };

const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
let wgpOn, wgpOff;
try {
  wgpOn = await loadEntry(webgpu, `${base}/apps/web/screen-probes-demo.html?api=webgpu&sample=1`, webgpuTimeoutMs);
  wgpOff = await loadEntry(webgpu, `${base}/apps/web/screen-probes-demo.html?api=webgpu&probes=off&sample=1`, webgpuTimeoutMs);
} finally { await webgpu.close(); await served.close(); }
if (wgpOn.candela?.probes !== true) wgpOn.failures.push(`probes flag=${wgpOn.candela?.probes} != true`);
if (wgpOff.candela?.probes !== false) wgpOff.failures.push(`probes flag=${wgpOff.candela?.probes} != false`);
wgpOn.ok = wgpOn.ok && wgpOn.candela?.probes === true;
wgpOff.ok = wgpOff.ok && wgpOff.candela?.probes === false;
const webgpuDelta = Math.abs(lumOf(wgpOn) - lumOf(wgpOff));
const webgpuDeltaOk = webgpuDelta >= 5;
console.log(`WebGPU probes on/off centre-lum delta: ${webgpuDelta.toFixed(1)} (need >= 5) ${webgpuDeltaOk ? 'PASS' : 'FAIL'}`);
const webgpuRec = { on: wgpOn, off: wgpOff, delta: +webgpuDelta.toFixed(1), deltaOk: webgpuDeltaOk, ok: wgpOn.ok && wgpOff.ok && webgpuDeltaOk };
const record = { when: new Date().toISOString(), url: `${base}/apps/web/screen-probes-demo.html`, webgl2: wg, webgpu: webgpuRec, flatSky: flat, glossy: glossyRec, ok: wg.ok && webgpuRec.ok && flat.ok && glossyRec.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
