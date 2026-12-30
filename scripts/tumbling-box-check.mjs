#!/usr/bin/env node
// Tumbling Box Playground proof (#229): serves the page exactly
// as the docs build lays it out (plain static files: demo page +
// engine.js + physics.js + vendor/ siblings, no rewrites) and
// drives the real UI: default tilted drop tumbles and settles,
// sliders change physics parameters, Add a box stacks stably,
// Clear resets, and each joint mode constrains the box the way
// its Rapier joint should (revolute pin holds anchor distance
// ~0, spring oscillates around rest length, rope never exceeds
// its length but goes slack). Also samples pixels: lit scene
// draws, and the light gradient carries enough distinct levels
// that the engine dither (#222) keeps it band-free.
//   node scripts/tumbling-box-check.mjs [--out tumbling-box-check.json]
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import {
  collectPageErrors, launchOptions, opt, REPO_ROOT, serveDir, waitForFrames,
} from './harness.mjs';

const out = opt('out', 'tumbling-box-check.json');
const root = REPO_ROOT;

// Reproduce the docs-build static layout (scripts/build-docs.py
// theme_demos): page at demos/tumbling-box/index.html with
// engine.js/physics.js/vendor copied alongside.
const site = mkdtempSync(join(tmpdir(), 'candela-tumbling-site-'));
const demoDir = join(site, 'demos', 'tumbling-box');
cpSync(join(root, 'apps/web/tumbling-box-demo.html'),
  join(demoDir, 'index.html'), { recursive: true });
for (const sibling of ['engine.js', 'physics.js'])
  cpSync(join(root, 'apps/web', sibling), join(demoDir, sibling));
cpSync(join(root, 'apps/web/vendor'), join(demoDir, 'vendor'),
  { recursive: true });

// #244 S2/S6: shared harness server; sleeps below become state waits.
const served = await serveDir(site);
const base = served.base;

const record = { url: `${base}/demos/tumbling-box/index.html?sample=1`,
  ok: false, failures: [], legs: {} };
const fail = (msg) => record.failures.push(msg);

const browser = await puppeteer.launch(launchOptions('webgl2'));
try {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  await page.goto(record.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const state = () => page.evaluate(() => window.__candelaTumbling);
  const waitFor = (fn, timeout = 30000) =>
    page.waitForFunction(fn, { timeout, polling: 100 });
  // Observation-window waits (#244 S6): wait for the asserted state
  // itself, bounded; on timeout fall through to the assertion below
  // so the failure message names the observed values, not a sleep.
  const waitForState = async (fn, timeout = 20000) => {
    try { await waitFor(fn, timeout); } catch { /* assertion reports */ }
  };

  // Leg 1: default drop — tilted, spins, tumbles, settles flat.
  await waitFor(() => window.__candelaTumbling?.proof?.settled === true);
  let r = await state();
  record.legs.default = { lane: r.lane, proof: r.proof,
    main: { position: r.main.position, eulerDeg: r.main.eulerDeg,
      state: r.main.state, sleeping: r.main.sleeping } };
  if (r.lane !== 'webgl2') fail(`lane=${r.lane} != webgl2`);
  if (!(r.proof.startY >= 2)) fail(`startY=${r.proof.startY}`);
  if (r.proof.fell !== true) fail('box did not fall');
  if (r.proof.rotated !== true) fail('box did not rotate/tumble');
  if (!(Math.abs(r.proof.restY) < 0.08)) fail(`restY=${r.proof.restY}`);
  if (r.main.state !== 'settled') fail(`main state=${r.main.state}`);
  const readout = await page.evaluate(
    () => document.querySelector('#readout').textContent);
  record.legs.readout = readout;
  if (!readout.includes('settled')) fail(`readout missing settled: ${readout}`);

  // Pixels: lit scene draws; gradient levels (dither, no banding).
  const pixels = await page.evaluate(async () => {
    const { px, width, height } = await window.__candelaSample();
    let nonBg = 0;
    const colors = new Set();
    for (let i = 0; i < px.length; i += 4) {
      if (px[i] > 25 || px[i + 1] > 25 || px[i + 2] > 35) nonBg++;
      colors.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
    }
    return { nonBg, uniqueColors: colors.size, width, height };
  });
  record.legs.pixels = pixels;
  if (!(pixels.nonBg >= 500)) fail(`non-bg pixels=${pixels.nonBg} < 500`);
  if (!(pixels.uniqueColors >= 200))
    fail(`unique colors=${pixels.uniqueColors} < 200 (banding?)`);

  // Shadow leg (#250): paired on/off samples a frame apart — the
  // pixels that darken with shadows on are the box's ground
  // shadow footprint; two pairs seconds apart must show the
  // footprint centroid moving with the orbiting light.
  const shadowPair = () => page.evaluate(async () => {
    const wait2 = () => new Promise((res) =>
      requestAnimationFrame(() => requestAnimationFrame(res)));
    window.__candelaTumblingSetShadows(true);
    await wait2();
    const on = await window.__candelaSample();
    const drawCallsOn = window.__candelaTumbling.drawCalls;
    const lightOn = window.__candelaTumbling?.light?.position ?? null;
    window.__candelaTumblingSetShadows(false);
    await wait2();
    const off = await window.__candelaSample();
    const drawCallsOff = window.__candelaTumbling.drawCalls;
    const lightOff = window.__candelaTumbling?.light?.position ?? null;
    window.__candelaTumblingSetShadows(true);
    let shadowPx = 0, cx = 0, cy = 0;
    for (let y = 0; y < on.h; y++)
      for (let x = 0; x < on.w; x++) {
        const i = (y * on.w + x) * 4;
        const drop = (off.px[i] + off.px[i + 1] + off.px[i + 2])
          - (on.px[i] + on.px[i + 1] + on.px[i + 2]);
        if (drop > 60) { shadowPx++; cx += x; cy += y; }
      }
    return { shadowPx, drawCallsOn, drawCallsOff,
      centroid: shadowPx ? [cx / shadowPx, cy / shadowPx] : null,
      // Light position at the end of this pair — the position the
      // centroid actually sampled, not the one before the pair
      // started. A pair takes several frames; on a slow SwiftShader
      // runner the light swings during it, so a wait anchored to a
      // pre-pair position can already be satisfied by the time the
      // centroid is measured (#309: main CI moved only 23px).
      light: lightOff,
      // Horizontal light travel between the on and off samples.
      // If the light moved appreciably during the pair, the diff
      // mixes shadow darkening with pure light-motion shading,
      // which shrinks/grows the footprint for non-shadow reasons
      // (#310 CI head 9acbdde: second pair 1863px vs 16945px,
      // both at the same light height).
      pairDisp: (lightOn && lightOff)
        ? Math.hypot(lightOff[0] - lightOn[0], lightOff[2] - lightOn[2])
        : null };
  });
  // Re-capture a pair whose on/off samples straddled a light move
  // (up to 3 attempts, keep the least-drifting pair). pairDisp is
  // horizontal-only: height oscillation is handled by waitOpposite.
  const stablePair = async () => {
    let best = await shadowPair();
    for (let attempt = 0; attempt < 2
      && best.pairDisp != null && best.pairDisp > 1.2; attempt++) {
      const next = await shadowPair();
      if (next.pairDisp != null && next.pairDisp < best.pairDisp) best = next;
    }
    return best;
  };
  const shadow1 = await stablePair();
  // State wait (#244 S6), not a fixed sleep: the light orbits on
  // wall-clock time (0.9 rad/s, radius 3.2), so wait until it has
  // swung to roughly the opposite side of shadow1's measured light
  // (horizontal displacement > 5.8 of the 6.4 diameter) before the
  // second pair. Height must be back near shadow1's too (it
  // oscillates independently at 1.7 rad/s): at different heights
  // the footprint size dominates the centroid shift, masking the
  // angular move the leg is asserting.
  const waitOpposite = async (ref) => {
    try {
      await page.waitForFunction(([x0, y0, z0]) => {
        const p = window.__candelaTumbling?.light?.position;
        return p && Math.hypot(p[0] - x0, p[2] - z0) > 5.8
          && Math.abs(p[1] - y0) < 0.35;
      }, { timeout: 30000, polling: 100 }, [ref[0], ref[1], ref[2]]);
    } catch { /* assertion below reports observed values */ }
  };
  const lightDisp = (a, b) => (a && b ? Math.hypot(a[0] - b[0], a[2] - b[2]) : 0);
  await (shadow1.light ? waitOpposite(shadow1.light) : Promise.resolve());
  let shadow2 = await stablePair();
  // A pair itself takes frames, so shadow2 may still be close to
  // shadow1's measured light even after the wait above. Re-wait
  // relative to shadow2's own measured light and re-capture, up to
  // 3 attempts, before asserting.
  for (let attempt = 0; attempt < 2
    && lightDisp(shadow1.light, shadow2.light) <= 5.8; attempt++) {
    await waitOpposite(shadow2.light);
    shadow2 = await stablePair();
  }
  record.legs.pointShadow = { first: shadow1, second: shadow2 };
  if (!(shadow1.shadowPx > 2000 && shadow2.shadowPx > 2000))
    fail(`shadow footprint too small: ${shadow1.shadowPx}/${shadow2.shadowPx}px`);
  if (shadow1.drawCallsOn !== shadow1.drawCallsOff + 6)
    fail(`shadow draw calls on=${shadow1.drawCallsOn} off=${shadow1.drawCallsOff} (want +6)`);
  const centroidMove = shadow1.centroid && shadow2.centroid
    ? Math.hypot(shadow2.centroid[0] - shadow1.centroid[0],
        shadow2.centroid[1] - shadow1.centroid[1])
    : 0;
  if (!(centroidMove > 40))
    fail(`shadow centroid did not move with light: ${JSON.stringify(shadow1.centroid)} -> ${JSON.stringify(shadow2.centroid)}`);

  // Leg 2: sliders change live parameters; angle/spin apply on drop.
  await page.evaluate(() => {
    const set = (id, v) => {
      const el = document.querySelector('#' + id);
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('gravity', 20); set('restitution', 0.8); set('friction', 0.1);
    set('angle', 60); set('spin', 5);
  });
  await waitForFrames(page, 5);
  r = await state();
  record.legs.sliders = { settings: r.settings,
    friction: r.main.friction, restitution: r.main.restitution };
  if (r.settings.gravity !== 20) fail(`gravity setting=${r.settings.gravity}`);
  if (Math.abs(r.main.restitution - 0.8) > 0.01)
    fail(`live restitution=${r.main.restitution} != 0.8`);
  if (Math.abs(r.main.friction - 0.1) > 0.01)
    fail(`live friction=${r.main.friction} != 0.1`);
  const dropsBefore = r.dropCount;
  await page.click('#drop');
  await waitFor(() => window.__candelaTumbling.proof.startEuler !== null);
  r = await state();
  record.legs.redrop = { dropCount: r.dropCount,
    startEuler: r.proof.startEuler };
  if (r.dropCount !== dropsBefore + 1) fail('Drop it again did not re-drop');
  if (Math.abs(r.proof.startEuler[0] - 60) > 2)
    fail(`drop angle not applied: startEuler=${r.proof.startEuler}`);
  // Restore gentle defaults for the stacking leg.
  await page.evaluate(() => {
    const set = (id, v) => {
      const el = document.querySelector('#' + id);
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('gravity', 9.81); set('restitution', 0.25); set('friction', 0.6);
    set('angle', 25); set('spin', 2);
  });
  await page.click('#drop');
  await waitFor(() => window.__candelaTumbling.proof.settled === true);

  // Leg 3: Add a box x3 — stacks and rests stably, none sink.
  await page.click('#add');
  await waitFor(() => window.__candelaTumbling.boxCount === 2);
  await page.click('#add');
  await waitFor(() => window.__candelaTumbling.boxCount === 3);
  await page.click('#add');
  await waitFor(() => window.__candelaTumbling.boxCount === 4);
  await waitForState(() => window.__candelaTumbling.main.speed < 0.5);
  r = await state();
  record.legs.stack = { boxCount: r.boxCount,
    mainY: r.main.position[1], mainSpeed: r.main.speed };
  if (!(r.main.position[1] > -0.1)) fail(`main sank: y=${r.main.position[1]}`);
  if (!(r.main.speed < 0.5)) fail(`stack not stable: main speed=${r.main.speed}`);

  // Leg 4: Clear resets to the single main box.
  await page.click('#clear');
  await waitFor(() => window.__candelaTumbling.boxCount === 1);
  record.legs.clear = { boxCount: (await state()).boxCount };

  // Leg 5: revolute pin — attach point stays at the anchor while
  // the box swings (orientation changes).
  await page.click('[data-joint="revolute"]');
  await waitForState(() => window.__candelaTumbling.proof.rotated === true &&
    window.__candelaTumbling.jointStats.maxDist > 0);
  r = await state();
  record.legs.revolute = { jointStats: r.jointStats,
    eulerDeg: r.main.eulerDeg, position: r.main.position };
  if (r.jointMode !== 'revolute') fail(`jointMode=${r.jointMode}`);
  if (!(r.jointStats.maxDist < 0.08))
    fail(`revolute pin drifted: maxDist=${r.jointStats.maxDist}`);
  if (r.proof.rotated !== true) fail('revolute box did not swing/rotate');

  // Leg 6: spring — anchor distance oscillates around rest length.
  await page.click('[data-joint="spring"]');
  await waitForState(() => {
    const j = window.__candelaTumbling.jointStats;
    return j.maxDist - j.minDist > 0.25;
  });
  r = await state();
  record.legs.spring = { jointStats: r.jointStats };
  if (!(r.jointStats.maxDist - r.jointStats.minDist > 0.25))
    fail(`spring did not oscillate: ${JSON.stringify(r.jointStats)}`);

  // Leg 7: rope — never exceeds length, goes slack at some point.
  await page.click('[data-joint="rope"]');
  await waitForState(() => window.__candelaTumbling.jointStats.minDist < 1.6);
  r = await state();
  record.legs.rope = { jointStats: r.jointStats };
  if (!(r.jointStats.maxDist <= 1.9 + 0.08))
    fail(`rope overstretched: maxDist=${r.jointStats.maxDist}`);
  if (!(r.jointStats.minDist < 1.6))
    fail(`rope never slack: minDist=${r.jointStats.minDist}`);

  if (pageErrors.length) fail(`pageerror: ${pageErrors.join(' | ')}`);
} finally {
  await browser.close();
  await served.close();
}
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify({ ok: record.ok, failures: record.failures,
  legs: record.legs }, null, 2));
process.exit(record.ok ? 0 : 1);
