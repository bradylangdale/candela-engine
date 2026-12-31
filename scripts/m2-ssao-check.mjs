#!/usr/bin/env node
// #314: GTAO horizon integration on both lanes. Asserts the
// __candela contract (frame>=30, drawCalls 3/3, triangles 15/15,
// glError null), and the AO pixel proof: a ground point beside
// the occluder cube is darker than an open ground point on both
// lanes (WebGL2 via scene FBO + GTAO quad, WebGPU via sceneTex).
// Acceptance 2/3: Suzanne-calibrated candidate (Brady 2026-12-31:
// strength/bias weren't right; right-column cubes perfect):
// world-space bias 0.01 + linear-in-sin visibility. Gates are
// calibrated bounds, not strength floors: darkening/aoDelta in
// (0,12]%, face contact row within [0.75,1.0]x top. Band version
// (~16%, bottom/top ~0.55, step 52) and invisible subtle version
// (~1.5% Suzanne crevice, corr 0.48) both fail the intent;
// multi-bounce proven by flag + bounceLift >= 0.
// Acceptance 4: sustained fps over a relative 120-frame window
// (starting at frame>=30) AO-on vs AO-off per lane, recorded as
// ms/frame; Tier 0 budget: GTAO pass < 1.0ms @ 1080p
// (Jimenez ~0.5ms class). Headless SwiftShader here is
// correctness evidence only — no 1080p GPU claim from this run.
// Acceptance 5: the cube side-face profile (vertical column on
// the +X face, 0.05 steps, AO on) must be smooth — no adjacent
// step > 15/255 — and the two lanes must agree per row within
// 20/255 (lane-parity pixel gate, #314 HOLD #2).
//   node scripts/m2-ssao-check.mjs [--out m2-ssao-check.json]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'm2-ssao-check.json');
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
// #254 batch 1: shared harness server/opt/pageerror (was own MIME table + server).
const served = await serveRepo();
const base = served.base;

// 3x3 mean luminance at projected world points (ground y=-0.5).
async function lumAt(page, sample, x, y, z, api) {
  const p = await page.evaluate(([x, y, z]) => window.__candelaProject(x, y, z), [x, y, z]);
  if (!p) return null;
  // Engine sample() returns top-down rows on both lanes (#204).
  const row = Math.round(p.y);
  let sum = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const px = Math.round(p.x) + dx, py = row + dy;
    if (px < 0 || py < 0 || px >= sample.w || py >= sample.h) continue;
    const i = (py * sample.w + px) * 4;
    sum += (sample.px[i] + sample.px[i + 1] + sample.px[i + 2]) / 3; n++;
  }
  return n ? +(sum / n).toFixed(2) : null;
}

// Vertical luminance column on the cube's +X face (x=0.5, z=0.15
// toward the camera, y from -0.35 to 0.35 in 0.05 steps — inside
// the face, away from both edges). Smoothness + lane-parity gate.
async function faceProfile(page, sample, api) {
  const rows = [];
  for (let y = -0.35; y <= 0.3501; y += 0.05) {
    const lum = await lumAt(page, sample, 0.5, +(y.toFixed(2)), 0.15, api);
    rows.push({ y: +(y.toFixed(2)), lum });
  }
  return rows;
}

function urlFor(api, extra) {
  const q = [];
  if (api === 'webgpu') q.push('api=webgpu', 'sample=1');
  if (extra) q.push(extra);
  return q.length ? `?${q.join('&')}` : '';
}

async function sustainedFps(page, timeout) {
  return page.evaluate(() => new Promise((resolve) => {
    let start = null;
    const tick = () => {
      const frame = window.__candelaFrame ?? 0;
      if (start === null) {
        if (frame < 30) { requestAnimationFrame(tick); return; }
        start = { frame, t: performance.now() };
      }
      if (frame >= start.frame + 120) {
        const elapsedMs = performance.now() - start.t;
        resolve({ startFrame: start.frame, endFrame: frame, elapsedMs,
          fps: Math.round((frame - start.frame) / (elapsedMs / 1000) * 100) / 100,
          msPerFrame: Math.round((elapsedMs / (frame - start.frame)) * 100) / 100 });
      } else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })).catch((e) => ({ error: String(e.message || e) }));
}

async function loadVariant(browser, api, extra, timeout, measureFps = true) {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  const entry = { candela: null, proof: null, creviceLum: null, openLum: null, fps: null, errors: pageErrors };
  try {
    await page.goto(`${base}/apps/web/m2-ssao-demo.html${urlFor(api, extra)}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    entry.proof = await page.evaluate(() => window.__candelaGTAOProof);
    if (!entry.candela?.initError) {
      const sample = await page.evaluate(() => window.__candelaSample());
      entry.creviceLum = await lumAt(page, sample, 0.75, -0.5, 0, api);
      entry.openLum = await lumAt(page, sample, 2.5, -0.5, 0, api);
      // #340: bounce variant's fps is never read or asserted; its
      // 120-frame window was pure CI time on both lanes.
      if (measureFps) entry.fps = await sustainedFps(page, timeout);
    }
  } catch (e) { entry.errors.push(`exception: ${e.message}`); }
  await page.close();
  return entry;
}

async function runLane(browser, api, expectDrawCalls, expectTriangles, timeout) {
  const entry = { api, ok: false, failures: [], candela: null, proof: null, creviceLum: null, openLum: null, darkening: null,
    aoOff: null, bounce: null, aoDelta: null, bounceLift: null, fpsOn: null, fpsOff: null, aoPassMs: null, faceProfile: null, faceMaxDelta: null };
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  try {
    await page.goto(`${base}/apps/web/m2-ssao-demo.html${urlFor(api, null)}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    entry.proof = await page.evaluate(() => window.__candelaGTAOProof);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls !== expectDrawCalls) entry.failures.push(`drawCalls=${L.drawCalls} != ${expectDrawCalls}`);
    if (L.triangles !== expectTriangles) entry.failures.push(`triangles=${L.triangles} != ${expectTriangles}`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.gtao !== true) entry.failures.push('gtao flag not set');
    if (entry.proof?.aoPass !== true) entry.failures.push(`aoPass=${entry.proof?.aoPass} for ${api}`);
    if (entry.proof?.directions !== 16) entry.failures.push(`directions=${entry.proof?.directions} != 16`);
    if (!L.initError) {
      const sample = await page.evaluate(() => window.__candelaSample());
      entry.creviceLum = await lumAt(page, sample, 0.75, -0.5, 0, api);
      entry.openLum = await lumAt(page, sample, 2.5, -0.5, 0, api);
      if (entry.creviceLum === null || entry.openLum === null)
        entry.failures.push(`projection missed: crevice=${entry.creviceLum} open=${entry.openLum}`);
      else {
        entry.darkening = +(((entry.openLum - entry.creviceLum) / entry.openLum) * 100).toFixed(1);
        if (!(entry.darkening > 0 && entry.darkening <= 12)) entry.failures.push(`darkening=${entry.darkening}% outside calibrated (0,12]%`);
      }
      entry.fpsOn = await sustainedFps(page, timeout);
      // Face-profile smoothness: adjacent 0.05 rows on the +X face
      // must not step by more than 15/255, and the contact row
      // (y=-0.35) must be darker than the open row (y=0.35).
      entry.faceProfile = await faceProfile(page, sample, api);
      if (entry.faceProfile.some((r) => r.lum === null))
        entry.failures.push(`faceProfile projection missed: ${JSON.stringify(entry.faceProfile)}`);
      else {
        let maxDelta = 0;
        for (let i = 1; i < entry.faceProfile.length; i++)
          maxDelta = Math.max(maxDelta, Math.abs(entry.faceProfile[i].lum - entry.faceProfile[i - 1].lum));
        entry.faceMaxDelta = +(Math.round(maxDelta * 100) / 100);
        if (maxDelta > 15) entry.failures.push(`faceProfile maxAdjacentDelta=${maxDelta} > 15/255`);
        const top = entry.faceProfile[entry.faceProfile.length - 1].lum;
        const bottom = entry.faceProfile[0].lum;
        if (bottom > top || bottom < top * 0.75)
          entry.failures.push(`faceProfile contact outside calibrated [0.75,1]x top: bottom=${bottom} top=${top}`);
      }
    }
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  if (pageErrors.length) entry.failures.push(`pageerror: ${pageErrors.join('; ')}`);
  await page.close();
  // Variants: AO-off and multi-bounce, same browser.
  if (!entry.failures.some((f) => f.startsWith('exception')) && entry.creviceLum !== null) {
    const off = await loadVariant(browser, api, 'ao=off', timeout);
    entry.aoOff = { candela: off.candela, proof: off.proof, creviceLum: off.creviceLum, openLum: off.openLum };
    if (off.errors.length) entry.failures.push(`ao=off: ${off.errors.join('; ')}`);
    if (off.proof?.aoPass !== false) entry.failures.push(`ao=off aoPass=${off.proof?.aoPass} != false`);
    if (off.creviceLum === null) entry.failures.push('ao=off projection missed');
    else {
      entry.aoDelta = +(((off.creviceLum - entry.creviceLum) / entry.creviceLum) * 100).toFixed(1);
      if (!(entry.aoDelta > 0 && entry.aoDelta <= 12)) entry.failures.push(`aoDelta=${entry.aoDelta}% outside calibrated (0,12]%`);
    }
    entry.fpsOff = off.fps;
    if (entry.fpsOn?.msPerFrame != null && off.fps?.msPerFrame != null)
      entry.aoPassMs = +(entry.fpsOn.msPerFrame - off.fps.msPerFrame).toFixed(2);
    const bnc = await loadVariant(browser, api, 'bounce=1', timeout, false);
    entry.bounce = { candela: bnc.candela, proof: bnc.proof, creviceLum: bnc.creviceLum, openLum: bnc.openLum };
    if (bnc.errors.length) entry.failures.push(`bounce=1: ${bnc.errors.join('; ')}`);
    if (bnc.proof?.multiBounce !== true) entry.failures.push(`bounce=1 multiBounce=${bnc.proof?.multiBounce} != true`);
    if (bnc.creviceLum === null) entry.failures.push('bounce=1 projection missed');
    else {
      entry.bounceLift = +(((bnc.creviceLum - entry.creviceLum) / entry.creviceLum) * 100).toFixed(1);
      if (entry.bounceLift < 0) entry.failures.push(`bounceLift=${entry.bounceLift}% < 0 (multi-bounce darkened)`);
    }
  }
  entry.ok = entry.failures.length === 0;
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
let wg;
try { wg = await runLane(webgl2, 'webgl2', 3, 15, timeoutMs); } finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
let wgp;
try { wgp = await runLane(webgpu, 'webgpu', 3, 15, webgpuTimeoutMs); } finally { await webgpu.close(); await served.close(); }
// Lane parity: same +X face column, AO on, both lanes — per row
// within 20/255.
const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-ssao-demo.html`, webgl2: wg, webgpu: wgp, ok: wg.ok && wgp.ok };
if (wg.faceProfile && wgp.faceProfile && wg.faceProfile.length === wgp.faceProfile.length
    && wg.faceProfile.every((r) => r.lum !== null) && wgp.faceProfile.every((r) => r.lum !== null)) {
  let maxDelta = 0;
  for (let i = 0; i < wg.faceProfile.length; i++)
    maxDelta = Math.max(maxDelta, Math.abs(wg.faceProfile[i].lum - wgp.faceProfile[i].lum));
  record.laneParity = { maxDelta: +(Math.round(maxDelta * 100) / 100), tolerance: 20, ok: maxDelta <= 20 };
  if (!record.laneParity.ok) record.ok = false;
} else record.laneParity = { ok: false, reason: 'missing faceProfile on one lane' }, record.ok = false;
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
