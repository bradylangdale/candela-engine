#!/usr/bin/env node
// #304 evidence capture: Cornell + tumbling-box presented screenshots,
// before (shadows off) / after (shadows on) at the same camera, plus
// perf delta (rAF frame-ms on/off, shadow on/off draw calls), plus a
// WebGPU --bias 0.5 red-before contact run.
//   node scripts/shadow-evidence-304.mjs
// Cornell high = near-ceiling light [0, 2.85, 0]; low = side light
// [1.8, 1.0, 0] (inside the room). SetLight changes the direct term
// only; the GI probe grid was baked with the page's initial light, so
// low/high pairs differ in direct shadow only. Tumbling light orbits
// on a time loop; the evidence pins it via __candelaTumblingSetLightPin
// so the before/after presented shots share one light (and height).
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import {
  collectPageErrors, launchOptions, presentedCanvasStats, REPO_ROOT,
  serveDir, serveRepo, waitForFrames,
} from './harness.mjs';

const frameTiming = () => new Promise((res) => {
  const deltas = []; let last = performance.now();
  const tick = () => {
    const now = performance.now(); deltas.push(now - last); last = now;
    if (deltas.length < 30) requestAnimationFrame(tick);
    else res(deltas);
  };
  requestAnimationFrame(tick);
});
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
// rAF deltas measured in-page (30 frames, SwiftShader headless); the
// demo's own state.frameMs is an EMA inside its render loop. The two
// disagree by design; both are recorded, never conflated.
const TIMING_NOTE = 'medianFrameMs* = median of 30 rAF deltas in-page; state.frameMs = demo render-loop EMA';

const browser = await puppeteer.launch(launchOptions('webgl2'));
const out = {};

// --- Cornell: high + low, before + after ---
{
  const served = await serveRepo();
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`${served.base}/apps/web/cornell-box-demo.html?sample=1&api=webgl2`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => window.__candelaCornell?.ok === true,
    { timeout: 30000, polling: 100 });
  const captures = {};
  for (const [name, light, shadowsOn] of [
    ['high-before', [0, 2.85, 0], false],
    ['high-after', [0, 2.85, 0], true],
    ['low-before', [1.8, 1.0, 0], false],
    ['low-after', [1.8, 1.0, 0], true],
  ]) {
    await page.evaluate(([x, y, z, on]) => {
      window.__candelaCornellSetLight(x, y, z);
      window.__candelaCornellSetShadows(on);
    }, [...light, shadowsOn]);
    await waitForFrames(page, 8);
    const timing = await page.evaluate(frameTiming);
    const presented = await presentedCanvasStats(page, '#scene', { bg: [8, 8, 10], tolerance: 8 });
    const png = await page.screenshot();
    writeFileSync(join(REPO_ROOT, `evidence/304/cornell-${name}.png`), png);
    if (name === 'high-after')
      writeFileSync(join(REPO_ROOT, 'evidence/304/cornell-after.png'), png);
    captures[name] = { light, shadowsOn, medianFrameMs: median(timing), presented,
      state: await page.evaluate(() => window.__candelaCornell) };
  }
  out.cornell = { lane: 'webgl2', timingNote: TIMING_NOTE, captures,
    pageErrors: errors,
    medianFrameMsShadowsOn: captures['high-after'].medianFrameMs,
    medianFrameMsShadowsOff: captures['high-before'].medianFrameMs };
  await page.close(); served.close();
}

// --- Tumbling: before (off) + after (on), timing both ways ---
{
  const site = mkdtempSync(join(tmpdir(), 'candela-tumbling-evidence-'));
  const demoDir = join(site, 'demos', 'tumbling-box');
  cpSync(join(REPO_ROOT, 'apps/web/tumbling-box-demo.html'), join(demoDir, 'index.html'), { recursive: true });
  for (const s of ['engine.js', 'physics.js'])
    cpSync(join(REPO_ROOT, 'apps/web', s), join(demoDir, s));
  cpSync(join(REPO_ROOT, 'apps/web/vendor'), join(demoDir, 'vendor'), { recursive: true });
  const served = await serveDir(site);
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`${served.base}/demos/tumbling-box/index.html?sample=1`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => window.__candelaTumbling?.proof?.settled === true,
    { timeout: 30000, polling: 100 });
  // Pin the orbiting light for the whole section: shadowPair and both
  // presented shots then share one light position/height instead of
  // the orbit swinging between captures (#304 reviewer blocked: the
  // unpinned pair differed by [-3.19,2.31,-0.27] vs [0.28,2.57,-3.19]).
  const pinnedLight = [3.2, 2.4, 0];
  await page.evaluate((p) => window.__candelaTumblingSetLightPin(p), pinnedLight);
  await waitForFrames(page, 8);
  const shadowPair = await page.evaluate(async () => {
    const wait2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.__candelaTumblingSetShadows(true); await wait2();
    const on = await window.__candelaSample();
    const drawCallsOn = window.__candelaTumbling.drawCalls;
    window.__candelaTumblingSetShadows(false); await wait2();
    const off = await window.__candelaSample();
    const drawCallsOff = window.__candelaTumbling.drawCalls;
    window.__candelaTumblingSetShadows(true);
    let shadowPx = 0, cx = 0, cy = 0;
    for (let y = 0; y < on.h; y++) for (let x = 0; x < on.w; x++) {
      const i = (y * on.w + x) * 4;
      const drop = (off.px[i] + off.px[i + 1] + off.px[i + 2]) - (on.px[i] + on.px[i + 1] + on.px[i + 2]);
      if (drop > 60) { shadowPx++; cx += x; cy += y; }
    }
    return { shadowPx, drawCallsOn, drawCallsOff,
      centroid: shadowPx ? [cx / shadowPx, cy / shadowPx] : null };
  });
  // Before: shadows off, presented shot + timing.
  await page.evaluate(() => window.__candelaTumblingSetShadows(false));
  await waitForFrames(page, 8);
  const timingOff = await page.evaluate(frameTiming);
  const beforePresented = await presentedCanvasStats(page, '#scene', { bg: [0, 0, 0], tolerance: 8 });
  const beforePng = await page.screenshot();
  writeFileSync(join(REPO_ROOT, 'evidence/304/tumbling-before.png'), beforePng);
  const beforeLight = await page.evaluate(() => window.__candelaTumbling.light?.position);
  // After: shadows on, presented shot + timing.
  await page.evaluate(() => window.__candelaTumblingSetShadows(true));
  await waitForFrames(page, 8);
  const timingOn = await page.evaluate(frameTiming);
  const presented = await presentedCanvasStats(page, '#scene', { bg: [0, 0, 0], tolerance: 8 });
  const png = await page.screenshot();
  writeFileSync(join(REPO_ROOT, 'evidence/304/tumbling-after.png'), png);
  const st = await page.evaluate(() => window.__candelaTumbling);
  const lightSame = (a, b) => a && b && a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
  if (!lightSame(beforeLight, pinnedLight) || !lightSame(st.light?.position, pinnedLight))
    throw new Error(`tumbling pair not same-light: before=${JSON.stringify(beforeLight)} after=${JSON.stringify(st.light?.position)} pinned=${JSON.stringify(pinnedLight)}`);
  await page.evaluate(() => window.__candelaTumblingSetLightPin(null));
  out.tumbling = { lane: st.lane, light: st.light?.position, beforeLight, pinnedLight, sameLight: true,
    shadowPair, timingNote: TIMING_NOTE,
    medianFrameMsShadowsOn: median(timingOn),
    medianFrameMsShadowsOff: median(timingOff),
    presented, beforePresented, pageErrors: errors,
    main: { position: st.main.position, eulerDeg: st.main.eulerDeg, state: st.main.state } };
  await page.close(); served.close();
}
await browser.close();

// --- WebGPU red-before: --bias 0.5 must fail the contact gate ---
{
  const r = spawnSync(process.execPath,
    [join(REPO_ROOT, 'scripts/shadow-contact-check.mjs'), '--profile', 'webgpu',
      '--bias', '0.5', '--out', join(REPO_ROOT, 'evidence/304/contact-before-webgpu.json')],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1024 * 1024 * 4 });
  let record = null;
  try { record = JSON.parse(r.stdout); } catch { /* record parsed from file below */ }
  out.contactWebgpuRedBefore = { exitCode: r.status, ok: record?.ok ?? null,
    failureCount: record?.failures?.length ?? null, failures: record?.failures ?? null,
    stderrTail: (r.stderr || '').trim().split('\n').slice(-3) };
}
writeFileSync(join(REPO_ROOT, 'evidence/304/demo-evidence.json'),
  JSON.stringify(out, null, 2));
console.log(JSON.stringify({ cornell: out.cornell && {
    medianFrameMsShadowsOn: out.cornell.medianFrameMsShadowsOn,
    medianFrameMsShadowsOff: out.cornell.medianFrameMsShadowsOff,
    highAfter: out.cornell.captures['high-after'].presented,
    pageErrors: out.cornell.pageErrors },
  tumbling: out.tumbling && { shadowPair: out.tumbling.shadowPair,
    medianFrameMsShadowsOn: out.tumbling.medianFrameMsShadowsOn,
    medianFrameMsShadowsOff: out.tumbling.medianFrameMsShadowsOff,
    pageErrors: out.tumbling.pageErrors },
  contactWebgpuRedBefore: out.contactWebgpuRedBefore }, null, 2));
