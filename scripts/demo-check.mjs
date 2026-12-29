#!/usr/bin/env node
// Unified demo check (#93): one run proves both lanes.
//  WebGL2 lane: load demo.html on the WebGL2 profile, wait for
//    __candelaFrame >= min-frames, then readPixels pixelCheck in-page
//    (preserveDrawingBuffer:true on the canvas) — count non-clear-colour
//    pixels and distinct colours; a single triangle / blank frame fails.
//    __candela must publish drawCalls===4, triangles===3952, ok===true
//    (box 12 + quad 2 + ground 2 + Suzanne monkey 3936), and
//    window.__candelaMonkey must prove the glTF loader ran
//    (ok present since #87; the getError drain is the page's own).
//  WebGPU lane: load demo.html on the chosen WebGPU profile and call
//    window.__candelaWebGPUProbe() — requestAdapter retry, adapter.info +
//    isFallbackAdapter + powerPreference, uncaptured-error + validation
//    error scope around setup/frame 1, buffer.mapAsync readback.
//    Then window.__candelaWebGPUShadowProof() (#144): a real WGSL render —
//    shadow pass + PCF4 ground + occluder cube into an offscreen target,
//    copyTextureToBuffer readback, counts shadowed/lit/cube pixels.
// #244 S2/S3: self-serves the repo when --url is omitted (the external
// http.server step is why two workflows duplicated this check), both
// lanes collect pageerror, and each lane gets a PRESENTED-canvas leg
// (element screenshot of #gl — compositor output, not readback):
//  - WebGL2: hard gate, non-clear ratio >= 5% of the canvas element
//    (measured 46.9% / 1094 distinct colours locally; the old floor
//    was 100px of 960x540 = 0.019% — a 100px triangle passed).
//  - WebGPU (?api=webgpu, surface-enabled 'webgpu' profile, no
//    sample() unlock): presentedMeanLum gate as in m2-ibl-check, plus
//    full stats recorded. Distinct-colour/ratio hard gate deferred:
//    headless SwiftShader in some environments composites the WebGPU
//    canvas solid white (observed locally, distinct=1) while CI's
//    Chrome flushes it (m2-ibl presented leg) — recorded stats from
//    CI runs are the evidence needed before tightening (waiver item).
// Usage: node scripts/demo-check.mjs [--url URL] [--profile webgpu|webgpu-vulkan|webgpu-native]
//        [--out FILE] [--min-frames N] [--timeout-ms N]
// No repo dependency: puppeteer-core + preinstalled Chrome.
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import {
  collectPageErrors, launchOptions, classifyAdapterNull, opt,
  presentedCanvasStats, serveRepo, waitForFrames,
} from './harness.mjs';

const urlOpt = opt('url', null);
const served = urlOpt ? null : await serveRepo();
const url = urlOpt ?? `${served.base}/apps/web/demo.html`;
const out = opt('out', 'demo-check.json');
const minFrames = Number(opt('min-frames', '30'));
const timeoutMs = Number(opt('timeout-ms', '60000'));
const webgpuProfile = opt('profile', 'webgpu');

const record = { url, webgpuProfile, lanes: {}, ok: false, failures: [] };
const fail = (msg) => record.failures.push(msg);

async function webgl2Lane() {
  const browser = await puppeteer.launch(launchOptions('webgl2'));
  try {
    const page = await browser.newPage();
    const pageErrors = collectPageErrors(page);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(
      (n) => window.__candelaFrame >= n, { timeout: timeoutMs }, minFrames);
    const candela = await page.evaluate(() => window.__candela);
    const pixelCheck = await page.evaluate(() => {
      const canvas = document.querySelector('#gl');
      const gl = canvas.getContext('webgl2');
      if (!gl) return { error: 'no webgl2 context' };
      const px = new Uint8Array(960 * 540 * 4);
      gl.readPixels(0, 0, 960, 540, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // Clear colour is (0.02, 0.04, 0.12) ~ (5, 10, 31) in 8-bit.
      let nonClear = 0;
      const colours = new Set();
      for (let i = 0; i < px.length; i += 4) {
        if (px[i] !== 5 || px[i + 1] !== 10 || px[i + 2] !== 31) nonClear++;
        colours.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
      }
      return { nonClearPixels: nonClear, distinctColours: colours.size };
    });
    record.lanes.webgl2 = { candela, pixelCheck };
    if (!candela || candela.frame < minFrames) fail(`webgl2: frame=${candela?.frame} < min ${minFrames}`);
    if (!(candela?.fps > 0)) fail(`webgl2: fps=${candela?.fps} not >0`);
    if (candela?.drawCalls !== 4) fail(`webgl2: drawCalls=${candela?.drawCalls} != 4`);
    if (candela?.triangles !== 3952) fail(`webgl2: triangles=${candela?.triangles} != 3952`);
    if (candela?.ok !== true) fail(`webgl2: ok=${candela?.ok} != true (error=${candela?.error ?? 'none'})`);
    const monkey = candela?.monkey ?? null;
    if (monkey?.name !== 'Suzanne') fail(`webgl2: monkey=${JSON.stringify(monkey)} (loader did not publish Suzanne)`);
    if (monkey?.vertexCount !== 11808) fail(`webgl2: monkey vertexCount=${monkey?.vertexCount} != 11808`);
    if (monkey?.triangleCount !== 3936) fail(`webgl2: monkey triangleCount=${monkey?.triangleCount} != 3936`);
    if (monkey?.material?.metalness !== 0.3 || monkey?.material?.roughness !== 0.5)
      fail(`webgl2: monkey material=${JSON.stringify(monkey?.material)} != violet metalness 0.3 / roughness 0.5`);
    if (monkey?.offset?.[0] !== -1.6) fail(`webgl2: monkey offset=${JSON.stringify(monkey?.offset)} (expected x=-1.6, left of cube)`);
    if (pixelCheck?.error) fail(`webgl2: readPixels ${pixelCheck.error}`);
    else if (pixelCheck.nonClearPixels / (960 * 540) < 0.05)
      fail(`webgl2: non-clear ratio=${(pixelCheck.nonClearPixels / (960 * 540)).toFixed(4)} < 0.05 — blank/one-triangle frame (#244 S3 relative floor; measured ~0.47 presented)`);
    else if (pixelCheck.distinctColours < 4) fail(`webgl2: only ${pixelCheck.distinctColours} distinct colours (clear + box + quad + shading expected)`);
    // Presented-canvas leg (#244 S3): screenshot what a visitor sees.
    await waitForFrames(page, 3);
    const presented = await presentedCanvasStats(page, '#gl',
      { bg: [5, 10, 31], tolerance: 8 });
    record.lanes.webgl2.presented = presented;
    if (presented.nonBgRatio < 0.05)
      fail(`webgl2 presented: non-clear ratio=${presented.nonBgRatio.toFixed(4)} < 0.05 — presented canvas blank (readback can pass while presentation is broken)`);
    if (presented.distinct < 4)
      fail(`webgl2 presented: only ${presented.distinct} distinct colours`);
    if (pageErrors.length) fail(`webgl2 pageerror: ${pageErrors.join(' | ')}`);
  } finally { await browser.close(); }
}

async function webgpuLane() {
  const browser = await puppeteer.launch(launchOptions(webgpuProfile));
  try {
    const page = await browser.newPage();
    const pageErrors = collectPageErrors(page);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    const probe = await page.evaluate(() => window.__candelaWebGPUProbe());
    record.lanes.webgpu = { profile: webgpuProfile, probe };
    if (!probe.present) fail(`webgpu: ${probe.reason ?? classifyAdapterNull(3)}`);
    if (probe.present && probe.device !== true) fail(`webgpu: device=${probe.device} (${probe.error ?? 'no error captured'})`);
    if (probe.errors?.length) fail(`webgpu: errors ${JSON.stringify(probe.errors)}`);
    if (probe.present && probe.readback?.join(',') !== '1,2,3,4')
      fail(`webgpu: mapAsync readback=${JSON.stringify(probe.readback)} != [1,2,3,4]`);
    if (probe.deviceLost) fail(`webgpu: device lost (${probe.deviceLost})`);
    const shadow = await page.evaluate(() => window.__candelaWebGPUShadowProof());
    record.lanes.webgpu.shadow = shadow;
    if (!shadow.present) fail(`webgpu shadow: ${shadow.reason ?? 'no adapter'}`);
    if (shadow.present && shadow.device !== true) fail(`webgpu shadow: device=${shadow.device} (${shadow.error ?? 'no error captured'})`);
    if (shadow.errors?.length) fail(`webgpu shadow: errors ${JSON.stringify(shadow.errors)}`);
    if (!(shadow.shadowedPixels > 0)) fail(`webgpu shadow: shadowedPixels=${shadow.shadowedPixels} — PCF4 shadow pass produced no shadowed ground`);
    if (!(shadow.litPixels > 0)) fail(`webgpu shadow: litPixels=${shadow.litPixels} — no lit ground`);
    if (!(shadow.cubePixels > 0)) fail(`webgpu shadow: cubePixels=${shadow.cubePixels} — occluder cube not drawn`);
    if (pageErrors.length) fail(`webgpu pageerror: ${pageErrors.join(' | ')}`);
  } finally { await browser.close(); }
}

// Presented WebGPU leg (#244 S3): visitor path ?api=webgpu on the
// surface-enabled 'webgpu' profile (webgpu-vulkan disables the Vulkan
// surface — compositor canvas is solid white there by design, see
// m2-ibl-check). No sample() unlock. Gate is presentedMeanLum of
// non-clear pixels (m2-ibl precedent); distinct/ratio recorded for
// the tightening decision (see header).
async function webgpuPresentedOnce(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 1000 });
  const pageErrors = collectPageErrors(page);
  const sep = url.includes('?') ? '&' : '?';
  await page.goto(`${url}${sep}api=webgpu`,
    { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForFunction(
    (n) => window.__candelaFrame >= n || window.__candela?.ok === false,
    { timeout: timeoutMs }, minFrames);
  const candela = await page.evaluate(() => window.__candela);
  await waitForFrames(page, 3);
  const presented = await presentedCanvasStats(page, '#gl',
    { bg: [5, 10, 31], tolerance: 8 });
  // Mean lum of non-clear pixels, m2-ibl style: approximate from
  // recorded stats (clear pixels contribute ~0.05 lum).
  const presentedMeanLum = presented.nonBg
    ? Math.max(0, (presented.meanLum * presented.total -
        13 * (presented.total - presented.nonBg)) / presented.nonBg / 255)
    : 0;
  const entry = {
    frame: candela?.frame, ok: candela?.ok, error: candela?.error ?? null,
    presented, presentedMeanLum: +presentedMeanLum.toFixed(4), pageErrors,
  };
  await page.close();
  return entry;
}

async function webgpuPresentedLane() {
  const browser = await puppeteer.launch(launchOptions('webgpu'));
  try {
    // Cold SwiftShader adapter enumeration can miss the first load
    // (m2-ibl-check warmup/retry precedent): one fresh page retry
    // before declaring the leg dead. Failures are recorded, never
    // an uncaught crash that loses the whole record.
    let entry;
    try {
      entry = await webgpuPresentedOnce(browser);
      if (entry.ok !== true) {
        const first = entry;
        entry = await webgpuPresentedOnce(browser);
        entry.firstAttempt = { ok: first.ok, error: first.error };
      }
    } catch (e) {
      entry = { ok: false, error: `exception: ${e.message}`, pageErrors: [] };
    }
    record.lanes.webgpuPresented = entry;
    if (entry.ok !== true)
      fail(`webgpu presented: ok=${entry.ok} error=${entry.error ?? 'none'}`);
    if (!(entry.presentedMeanLum > 0.02))
      fail(`webgpu presented: presentedMeanLum=${entry.presentedMeanLum} <= 0.02 — presented canvas blank?`);
    if (entry.pageErrors?.length)
      fail(`webgpu presented pageerror: ${entry.pageErrors.join(' | ')}`);
  } finally { await browser.close(); }
}

await webgl2Lane();
await webgpuLane();
await webgpuPresentedLane();
if (served) await served.close();
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record));
process.exit(record.ok ? 0 : 1);
