#!/usr/bin/env node
// #304 evidence capture: Cornell + tumbling-box presented screenshots
// with shadows on, plus perf delta (frame ms, shadow on/off draw calls).
//   node scripts/shadow-evidence-304.mjs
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

const browser = await puppeteer.launch(launchOptions('webgl2'));
const out = {};

// --- Cornell ---
{
  const served = await serveRepo();
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`${served.base}/apps/web/cornell-box-demo.html?sample=1&api=webgl2`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => window.__candelaCornell?.ok === true,
    { timeout: 30000, polling: 100 });
  await page.evaluate(() => window.__candelaCornellSetLight(0, 2.85, 0));
  await waitForFrames(page, 8);
  const timing = await page.evaluate(frameTiming);
  const presented = await presentedCanvasStats(page, '#scene', { bg: [8, 8, 10], tolerance: 8 });
  const png = await page.screenshot();
  writeFileSync(join(REPO_ROOT, 'evidence/304/cornell-after.png'), png);
  out.cornell = { lane: 'webgl2', light: [0, 2.85, 0], medianFrameMs: median(timing),
    presented, pageErrors: errors,
    state: await page.evaluate(() => window.__candelaCornell) };
  await page.close(); served.close();
}

// --- Tumbling ---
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
  const timingOn = await page.evaluate(frameTiming);
  const presented = await presentedCanvasStats(page, '#scene', { bg: [0, 0, 0], tolerance: 8 });
  const png = await page.screenshot();
  writeFileSync(join(REPO_ROOT, 'evidence/304/tumbling-after.png'), png);
  const st = await page.evaluate(() => window.__candelaTumbling);
  out.tumbling = { lane: st.lane, light: st.light?.position, shadowPair,
    medianFrameMsShadowsOn: median(timingOn), presented, pageErrors: errors,
    main: { position: st.main.position, eulerDeg: st.main.eulerDeg, state: st.main.state } };
  await page.close(); served.close();
}
await browser.close();
writeFileSync(join(REPO_ROOT, 'evidence/304/demo-evidence.json'),
  JSON.stringify(out, null, 2));
console.log(JSON.stringify({ cornell: out.cornell && { medianFrameMs: out.cornell.medianFrameMs, presented: out.cornell.presented, pageErrors: out.cornell.pageErrors },
  tumbling: out.tumbling && { shadowPair: out.tumbling.shadowPair, medianFrameMsShadowsOn: out.tumbling.medianFrameMsShadowsOn, pageErrors: out.tumbling.pageErrors } }, null, 2));
