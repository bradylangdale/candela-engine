#!/usr/bin/env node
// Cornell Box GI proof (#234 bake, #241 real-time dynamic light):
// serves the page exactly as the docs build lays it out (plain
// static: demo page + engine.js sibling, no rewrites) and asserts
// colour bleeding in actual pixels: floor near the red wall is
// red-tinted, near the green wall green-tinted, centre
// near-neutral; toggling GI off removes the tint (direct light
// only); block side faces carry the wall colour they face. The
// #241 legs assert the light auto-orbits by default, that pinning
// it left vs right flips which floor side is brighter in pixels
// and in the CPU floor-tint contract (relight tracks the light,
// no re-bake), and that the per-frame GI relight stays inside its
// ms budget. Also checks gradient colour count (engine dither,
// no banding). Sample points are world-space, projected through
// the page's own camera contract.
//   node scripts/cornell-box-check.mjs [--out cornell-box-check.json]
// #255: migrated onto scripts/harness.mjs (serveRepo / opt /
// collectPageErrors / waitForFrames / presentedCanvasStats); the
// fixed sleep()s are replaced by version/frame waits. Presented
// legs (#244 S3 pattern) screenshot the canvas element on both
// lanes alongside the __candelaSample() readback legs; the WebGPU
// leg records presented stats with the same hard floors.
//   node scripts/cornell-box-check.mjs --api webgpu  (runs the
//   readback legs, incl. the #250 shadow leg, on the WebGPU lane;
//   CI SwiftShader lane — the presented WebGPU leg below always
//   runs either way)
//   node scripts/cornell-box-check.mjs --skip-webgpu-presented
//     (WebGL2 readback legs only — CI cornell leg)
//   node scripts/cornell-box-check.mjs --webgpu-presented-only
//     (WebGPU presented leg only — CI cornell-webgpu leg)
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, hasFlag, launchOptions, opt, presentedCanvasStats, serveRepo, waitForFrames } from './harness.mjs';

const api = opt('api', 'webgl2');
const out = opt('out', 'cornell-box-check.json');
const served = await serveRepo();
const base = served.base;

const record = { url: `${base}/apps/web/cornell-box-demo.html?sample=1&api=${api}`,
  api,
  ok: false, failures: [], legs: {} };
const fail = (msg) => record.failures.push(msg);

// World-space sample points on white surfaces.
const POINTS = {
  floorNearRed: [-1.65, 0.02, 0.9],
  floorCentre: [0, 0.02, 0.9],
  floorNearGreen: [1.65, 0.02, 0.9],
  backNearRed: [-1.55, 1.6, -1.98],
  backNearGreen: [1.55, 1.6, -1.98],
};

if (!hasFlag('webgpu-presented-only')) {
  const browser = await puppeteer.launch(
    launchOptions(api === 'webgpu' ? 'webgpu-vulkan' : 'webgl2'));
  try {
    const page = await browser.newPage();
    const pageErrors = collectPageErrors(page);
    await page.goto(record.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(
      () => window.__candelaCornell?.ok === true, { timeout: 30000, polling: 100 });
    // SwiftShader frame rate varies wildly by runner; wait on
    // rendered frames (GI version bumps once per relight) instead
    // of wall-clock sleeps wherever convergence matters.
    const waitFrames = async (n) => {
      const v = await page.evaluate(() => window.__candelaCornell.version);
      await page.waitForFunction(
        (target) => window.__candelaCornell.version >= target,
        { timeout: 90000, polling: 100 }, v + n);
    };
    await waitFrames(2);

    const samplePoints = (points) => page.evaluate(async (pts) => {
      const { px, w, h } = await window.__candelaSample();
      const result = {};
      for (const [name, world] of Object.entries(pts)) {
        const [cx, cy] = window.__candelaCornellProject(world);
        const acc = [0, 0, 0];
        let n = 0;
        for (let y = Math.round(cy) - 4; y <= Math.round(cy) + 4; y++)
          for (let x = Math.round(cx) - 4; x <= Math.round(cx) + 4; x++) {
            if (x < 0 || y < 0 || x >= w || y >= h) continue;
            const i = (y * w + x) * 4;
            acc[0] += px[i]; acc[1] += px[i + 1]; acc[2] += px[i + 2];
            n++;
          }
        result[name] = acc.map((v) => Math.round(v / n));
      }
      const colors = new Set();
      for (let i = 0; i < px.length; i += 4)
        colors.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
      result.uniqueColors = colors.size;
      return result;
    }, points);

    const state = await page.evaluate(() => window.__candelaCornell);
    record.legs.state = state;
    if (state.lane !== api) fail(`lane=${state.lane} != ${api}`);
    if (state.giOn !== true) fail('GI not on by default');

    // Leg 0 (#241): light auto-orbits by default and the relight
    // stays inside its per-frame ms budget (192/384 probes/frame;
    // budget is generous for SwiftShader/shared-CPU runners — the
    // measured value is recorded either way).
    if (state.animate !== true) fail('light not auto-orbiting by default');
    const pos0 = state.lightPosition;
    // Sample giUpdateMs once per relight (version bump), never on a
    // wall-clock sleep: a slow runner still yields exactly 10
    // post-relight readings.
    const updateSamples = [];
    for (let i = 0; i < 10; i++) {
      const v = await page.evaluate(() => window.__candelaCornell.version);
      await page.waitForFunction(
        (target) => window.__candelaCornell.version > target,
        { timeout: 30000, polling: 100 }, v);
      updateSamples.push(
        await page.evaluate(() => window.__candelaCornell.giUpdateMs));
    }
    const pos1 = await page.evaluate(() => window.__candelaCornell.lightPosition);
    record.legs.animation = { pos0, pos1, updateSamples };
    // Frame-rate trap: version bumps once per frame, so at ~5 ms/frame
    // (headless SwiftShader) 10 relights advance the orbit phase by
    // only ~0.025 rad — near the x-extremum that is ~0.015 of travel,
    // below the 0.15 gate, even though the light is orbiting fine.
    // Keep sampling version bumps (threshold unchanged) until the
    // light has actually travelled, cap 60 relights.
    let attempts = 10;
    const dist = () => Math.hypot(
      pos1[0] - pos0[0], pos1[1] - pos0[1], pos1[2] - pos0[2]);
    while (dist() <= 0.15 && attempts < 60) {
      const v = await page.evaluate(() => window.__candelaCornell.version);
      await page.waitForFunction(
        (target) => window.__candelaCornell.version > target,
        { timeout: 30000, polling: 100 }, v);
      attempts++;
      const next = await page.evaluate(() => window.__candelaCornell.lightPosition);
      pos1[0] = next[0]; pos1[1] = next[1]; pos1[2] = next[2];
    }
    record.legs.animation = { pos0, pos1, updateSamples, relights: attempts };
    const moved = dist();
    if (!(moved > 0.15))
      fail(`light did not move over ${attempts} relights: ${pos0} -> ${pos1}`);
    const sorted = [...updateSamples].sort((a, b) => a - b);
    const medianUpdateMs = sorted[Math.floor(sorted.length / 2)];
    record.legs.medianGiUpdateMs = medianUpdateMs;
    if (!(medianUpdateMs < 12))
      fail(`median GI relight ${medianUpdateMs} ms >= 12 ms budget`);

    // Pin the light at the ceiling centre for the deterministic
    // bleeding legs (the #234 assertions), let hysteresis settle.
    await page.evaluate(() => window.__candelaCornellSetLight(0, 2.85, 0));
    await waitFrames(8);

    // Leg 1: GI on — bleeding present with the right sign and size.
    const on = await samplePoints(POINTS);
    record.legs.giOn = on;
    // Presented-canvas leg (#244 S3): screenshot the canvas element
    // (compositor output, no __candelaSample unlock) alongside the
    // readback legs. Clear colour [0.03,0.03,0.04] ≈ [8,8,10].
    await waitForFrames(page, 3);
    const presentedWebgl2 = await presentedCanvasStats(page, '#scene',
      { bg: [8, 8, 10], tolerance: 8 });
    record.legs.presentedWebgl2 = presentedWebgl2;
    if (presentedWebgl2.nonBgRatio < 0.05)
      fail(`webgl2 presented: non-clear ratio=${presentedWebgl2.nonBgRatio.toFixed(4)} < 0.05 — presented canvas blank`);
    if (presentedWebgl2.distinct < 4)
      fail(`webgl2 presented: only ${presentedWebgl2.distinct} distinct colours`);
    const redTint = on.floorNearRed[0] - on.floorNearRed[1];
    const greenTint = on.floorNearGreen[1] - on.floorNearGreen[0];
    const centreTint = Math.abs(on.floorCentre[0] - on.floorCentre[1]);
    // #373 leg 3: two-sided GI-strength bounds (floor-only >=12 let a
    // 3x-exaggerated GI pass). Calibrated 2026-12-31 from measured
    // redTint=19, greenTint=20 (upper = 2x headroom; 3x exaggeration
    // ~57-60 fails). Negative control: upper 18 fails on measured 19/20.
    if (!(redTint >= 12))
      fail(`floor near red wall tint R-G=${redTint} < 12 (${on.floorNearRed})`);
    if (!(redTint <= 40))
      fail(`floor near red wall tint R-G=${redTint} > 40 (GI over-strength) (${on.floorNearRed})`);
    if (!(greenTint >= 12))
      fail(`floor near green wall tint G-R=${greenTint} < 12 (${on.floorNearGreen})`);
    if (!(greenTint <= 40))
      fail(`floor near green wall tint G-R=${greenTint} > 40 (GI over-strength) (${on.floorNearGreen})`);
    if (!(centreTint <= Math.min(redTint, greenTint) / 2))
      fail(`floor centre tint ${centreTint} not near-neutral vs edges ${redTint}/${greenTint}`);
    if (!(on.backNearRed[0] - on.backNearRed[1] >= 8))
      fail(`back wall near red tint=${on.backNearRed}`);
    if (!(on.backNearRed[0] - on.backNearRed[1] <= 32))
      fail(`back wall near red tint > 32 (GI over-strength) ${on.backNearRed}`);
    if (!(on.backNearGreen[1] - on.backNearGreen[0] >= 8))
      fail(`back wall near green tint=${on.backNearGreen}`);
    if (!(on.backNearGreen[1] - on.backNearGreen[0] <= 32))
      fail(`back wall near green tint > 32 (GI over-strength) ${on.backNearGreen}`);
    if (!(on.uniqueColors >= 200))
      fail(`unique colors=${on.uniqueColors} < 200 (banding?)`);

    // Leg 2: GI off — tint collapses to direct-only near-neutral.
    // GI-off skips gi.update(), so grid.version freezes while the
    // render loop keeps presenting: wait on rendered frames, not
    // relight version (version wait timed out 90000ms on 660264b).
    await page.click('#gi-toggle');
    await waitForFrames(page, 2);
    const off = await samplePoints(POINTS);
    record.legs.giOff = off;
    const offRed = Math.abs(off.floorNearRed[0] - off.floorNearRed[1]);
    const offGreen = Math.abs(off.floorNearGreen[1] - off.floorNearGreen[0]);
    if (!(offRed <= redTint / 3))
      fail(`GI off floor-near-red tint ${offRed} did not collapse (on=${redTint})`);
    if (!(offGreen <= greenTint / 3))
      fail(`GI off floor-near-green tint ${offGreen} did not collapse (on=${greenTint})`);
    const offState = await page.evaluate(() => window.__candelaCornell);
    if (offState.giOn !== false) fail('toggle did not turn GI off');

    // Leg 3: GI back on + orbit — block side faces carry wall colour.
    await page.click('#gi-toggle');
    await page.evaluate(() => window.__candelaCornellSetOrbit(-0.55, 0.1));
    await waitFrames(2);
    const side = await samplePoints({
      shortCubeRightFace: [1.26, 0.4, -0.15],
    });
    record.legs.orbitGreenFace = side;
    // Side faces are direct-shadowed (GI-only), so absolute tint is
    // small; ratio is the signal.
    if (!(side.shortCubeRightFace[1] - side.shortCubeRightFace[0] >= 4 &&
        side.shortCubeRightFace[1] > side.shortCubeRightFace[0] * 1.08))
      fail(`short cube right face not green-tinted: ${side.shortCubeRightFace}`);
    await page.evaluate(() => window.__candelaCornellSetOrbit(0.55, 0.1));
    await waitFrames(2);
    const sideRed = await samplePoints({
      tallBlockLeftFace: [-1.26, 0.9, -0.7],
    });
    record.legs.orbitRedFace = sideRed;
    if (!(sideRed.tallBlockLeftFace[0] - sideRed.tallBlockLeftFace[1] >= 4 &&
        sideRed.tallBlockLeftFace[0] > sideRed.tallBlockLeftFace[1] * 1.08))
      fail(`tall block left face not red-tinted: ${sideRed.tallBlockLeftFace}`);

    // Leg 4 (#241): pin light left vs right — relight must flip
    // which floor side is brighter, in pixels and CPU tints, with
    // no re-bake (captureMs/version only advance by relight).
    await page.evaluate(() => window.__candelaCornellSetOrbit(0, 0.06));
    const total = (v) => v[0] + v[1] + v[2];
    await page.evaluate(() => window.__candelaCornellSetLight(-1.5, 2.4, 0.6));
    await waitFrames(10);
    const lightLeftPx = await samplePoints(POINTS);
    const lightLeftState = await page.evaluate(() => window.__candelaCornell);
    record.legs.lightLeft = { pixels: lightLeftPx, state: lightLeftState };
    await page.evaluate(() => window.__candelaCornellSetLight(1.5, 2.4, 0.6));
    await waitFrames(10);
    const lightRightPx = await samplePoints(POINTS);
    const lightRightState = await page.evaluate(() => window.__candelaCornell);
    record.legs.lightRight = { pixels: lightRightPx, state: lightRightState };
    if (!(total(lightLeftPx.floorNearRed) > total(lightLeftPx.floorNearGreen)))
      fail(`light left: floor-left not brighter in pixels ` +
        `${lightLeftPx.floorNearRed} vs ${lightLeftPx.floorNearGreen}`);
    if (!(total(lightRightPx.floorNearGreen) > total(lightRightPx.floorNearRed)))
      fail(`light right: floor-right not brighter in pixels ` +
        `${lightRightPx.floorNearGreen} vs ${lightRightPx.floorNearRed}`);
    if (!(total(lightLeftState.floorNearRed) >
          total(lightLeftState.floorNearGreen) * 1.1))
      fail(`light left: CPU floor tint did not shift left ` +
        `${lightLeftState.floorNearRed} vs ${lightLeftState.floorNearGreen}`);
    if (!(total(lightRightState.floorNearGreen) >
          total(lightRightState.floorNearRed) * 1.1))
      fail(`light right: CPU floor tint did not shift right ` +
        `${lightRightState.floorNearGreen} vs ${lightRightState.floorNearRed}`);
    if (lightLeftState.animate !== false || lightRightState.animate !== false)
      fail('pinning the light did not stop the orbit');

    // Leg 5 (#250): point-light cube shadows. Light pinned at the
    // ceiling centre; floor behind the tall block (between block
    // and red wall) must be measurably darker with shadows on than
    // off, while open floor centre is unchanged (no acne / no
    // global dimming), and the shadow passes show in draw calls.
    await page.evaluate(() => window.__candelaCornellSetLight(0, 2.85, 0));
    await waitFrames(4);
    const shadowPts = {
      behindTall: [-1.62, 0.02, -0.7],
      floorCentre: [0, 0.02, 0.9],
    };
    const shadowOnPx = await samplePoints(shadowPts);
    const shadowOnState = await page.evaluate(() => window.__candelaCornell);
    await page.click('#shadow-toggle');
    await waitFrames(3);
    const shadowOffPx = await samplePoints(shadowPts);
    const shadowOffState = await page.evaluate(() => window.__candelaCornell);
    record.legs.pointShadow = {
      on: shadowOnPx, off: shadowOffPx,
      drawCallsOn: shadowOnState.drawCalls,
      drawCallsOff: shadowOffState.drawCalls,
      frameMsOn: shadowOnState.frameMs,
      frameMsOff: shadowOffState.frameMs,
    };
    if (shadowOnState.shadowsOn !== true || shadowOffState.shadowsOn !== false)
      fail(`shadow toggle state on=${shadowOnState.shadowsOn} off=${shadowOffState.shadowsOn}`);
    if (!(total(shadowOnPx.behindTall) < total(shadowOffPx.behindTall) * 0.6))
      fail(`floor behind tall block not shadowed: on=${shadowOnPx.behindTall} off=${shadowOffPx.behindTall}`);
    if (!(Math.abs(total(shadowOnPx.floorCentre) - total(shadowOffPx.floorCentre))
        <= total(shadowOffPx.floorCentre) * 0.1))
      fail(`open floor centre changed with shadows: on=${shadowOnPx.floorCentre} off=${shadowOffPx.floorCentre}`);
    if (shadowOnState.drawCalls !== shadowOffState.drawCalls + 8 * 6)
      fail(`shadow draw calls on=${shadowOnState.drawCalls} off=${shadowOffState.drawCalls} (want +48: 8 casters × 6 cube faces)`);
    await page.click('#shadow-toggle');
    await waitFrames(2);

    // Leg 6 (#415): SDF soft shadow. Cube shadows OFF so the SDF
    // march is the only direct-term shadow: floor behind the tall
    // block darkens with SDF on, open floor centre stays put, and
    // the flat-field negative control removes the darkening.
    await page.click('#shadow-toggle');
    await waitFrames(3);
    const sdfOffPx = await samplePoints(shadowPts);
    const sdfOffState = await page.evaluate(() => window.__candelaCornell);
    await page.click('#sdf-toggle');
    await waitFrames(3);
    const sdfOnPx = await samplePoints(shadowPts);
    const sdfOnState = await page.evaluate(() => window.__candelaCornell);
    await page.evaluate(() => window.__candelaCornellSetSDF(true, true));
    await waitFrames(3);
    const sdfFlatPx = await samplePoints(shadowPts);
    record.legs.sdf = { off: sdfOffPx, on: sdfOnPx, flat: sdfFlatPx,
      bytes: sdfOnState.sdfBytes, budgetBytes: sdfOnState.sdfBudgetBytes,
      resolution: sdfOnState.sdfResolution, bakeMs: sdfOnState.sdfBakeMs,
      leak: sdfOnState.sdfLeak, leakRatio: sdfOnState.sdfLeakRatio,
      frameMsOff: sdfOffState.frameMs, frameMsOn: sdfOnState.frameMs,
      perf: { hardware: 'SwiftShader (headless CI, correctness only — not a perf claim)',
        resolution: '960x540', lane: api,
        frameMsOff: sdfOffState.frameMs, frameMsOn: sdfOnState.frameMs } };
    if (sdfOnState.sdfOn !== true) fail('SDF toggle did not turn on');
    if (!(sdfOnState.sdfBytes <= sdfOnState.sdfBudgetBytes))
      fail(`SDF ${sdfOnState.sdfBytes}B over budget ${sdfOnState.sdfBudgetBytes}B`);
    if (!(total(sdfOnPx.behindTall) < total(sdfOffPx.behindTall) * 0.75))
      fail(`SDF: floor behind tall block not soft-shadowed: on=${sdfOnPx.behindTall} off=${sdfOffPx.behindTall}`);
    if (!(Math.abs(total(sdfOnPx.floorCentre) - total(sdfOffPx.floorCentre))
        <= total(sdfOffPx.floorCentre) * 0.15))
      fail(`SDF: open floor centre changed: on=${sdfOnPx.floorCentre} off=${sdfOffPx.floorCentre}`);
    if (!(total(sdfFlatPx.behindTall) > total(sdfOnPx.behindTall) * 1.2))
      fail(`SDF flat negative control still dark: flat=${sdfFlatPx.behindTall} on=${sdfOnPx.behindTall}`);
    const leak64 = sdfOnState.sdfLeak?.find((r) => r.resolution === 64);
    if (!leak64 || typeof leak64.detected !== 'boolean')
      fail(`SDF thin-geometry leak rows missing: ${JSON.stringify(sdfOnState.sdfLeak)}`);
    if (typeof sdfOnState.sdfLeakRatio !== 'number'
      || Math.abs(sdfOnState.sdfLeakRatio - 2 / 3) > 1e-9)
      fail(`SDF leak ratio=${sdfOnState.sdfLeakRatio} (want 2/3: 32^3/64^3 leak, 128^3 hits)`);
    if (!Number.isFinite(sdfOffState.frameMs) || !Number.isFinite(sdfOnState.frameMs))
      fail(`SDF perf leg: frameMs off=${sdfOffState.frameMs} on=${sdfOnState.frameMs}`);
    await page.evaluate(() => window.__candelaCornellSetSDF(false));
    await page.click('#shadow-toggle');
    await waitFrames(2);

    if (pageErrors.length) fail(`page errors: ${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
  }
}
if (hasFlag('skip-webgpu-presented')) await served.close();

// Presented-canvas leg, WebGPU lane: presented stats recorded with
// the same hard floors as WebGL2 (headless SwiftShader only — never
// a device claim). Readback legs stay WebGL2-only.
if (!hasFlag('skip-webgpu-presented')) {
  const webgpuBrowser = await puppeteer.launch(launchOptions('webgpu'));
  try {
    const page = await webgpuBrowser.newPage();
    const pageErrors = collectPageErrors(page);
    await page.goto(`${base}/apps/web/cornell-box-demo.html?api=webgpu&sample=1`,
      { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction(
      () => window.__candelaCornell?.ok === true, { timeout: 120000, polling: 100 });
    await waitForFrames(page, 3);
    const state = await page.evaluate(() => window.__candelaCornell);
    record.legs.webgpuState = state;
    if (state.lane !== 'webgpu') fail(`webgpu lane=${state.lane} != webgpu`);
    const presentedWebgpu = await presentedCanvasStats(page, '#scene',
      { bg: [8, 8, 10], tolerance: 8 });
    record.legs.presentedWebgpu = presentedWebgpu;
    if (presentedWebgpu.nonBgRatio < 0.05)
      fail(`webgpu presented: non-clear ratio=${presentedWebgpu.nonBgRatio.toFixed(4)} < 0.05 — presented canvas blank`);
    if (presentedWebgpu.distinct < 4)
      fail(`webgpu presented: only ${presentedWebgpu.distinct} distinct colours`);
    if (pageErrors.length) fail(`webgpu page errors: ${pageErrors.join('; ')}`);
  } catch (e) {
    fail(`webgpu presented leg exception: ${e.message}`);
  } finally {
    await webgpuBrowser.close();
    await served.close();
  }
}

record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(`cornell-box-check: ${record.ok ? 'ok' : 'FAILED'}`);
console.log(JSON.stringify(record.legs, null, 2));
if (!record.ok) {
  for (const f of record.failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
