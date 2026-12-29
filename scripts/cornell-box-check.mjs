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
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : 'cornell-box-check.json';
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const site = mkdtempSync(join(tmpdir(), 'candela-cornell-site-'));
const demoDir = join(site, 'demos', 'cornell-box');
cpSync(join(root, 'apps/web/cornell-box-demo.html'),
  join(demoDir, 'index.html'), { recursive: true });
cpSync(join(root, 'apps/web/engine.js'), join(demoDir, 'engine.js'));

const MIME = { '.html': 'text/html', '.js': 'text/javascript',
  '.mjs': 'text/javascript', '.json': 'application/json',
  '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  const reqPath = decodeURIComponent(
    new URL(req.url, 'http://x').pathname).replace(/^\//, '');
  const path = normalize(join(site, reqPath));
  if (!path.startsWith(site) || !existsSync(path)) {
    res.writeHead(404); res.end('not found'); return;
  }
  const ext = '.' + path.split('.').pop();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const record = { url: `${base}/demos/cornell-box/index.html?sample=1`,
  ok: false, failures: [], legs: {} };
const fail = (msg) => record.failures.push(msg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// World-space sample points on white surfaces.
const POINTS = {
  floorNearRed: [-1.65, 0.02, 0.9],
  floorCentre: [0, 0.02, 0.9],
  floorNearGreen: [1.65, 0.02, 0.9],
  backNearRed: [-1.55, 1.6, -1.98],
  backNearGreen: [1.55, 1.6, -1.98],
};

const browser = await puppeteer.launch(launchOptions('webgl2'));
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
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
  if (state.lane !== 'webgl2') fail(`lane=${state.lane} != webgl2`);
  if (state.giOn !== true) fail('GI not on by default');

  // Leg 0 (#241): light auto-orbits by default and the relight
  // stays inside its per-frame ms budget (192/384 probes/frame;
  // budget is generous for SwiftShader/shared-CPU runners — the
  // measured value is recorded either way).
  if (state.animate !== true) fail('light not auto-orbiting by default');
  const pos0 = state.lightPosition;
  const updateSamples = [];
  for (let i = 0; i < 10; i++) {
    await sleep(120);
    updateSamples.push(
      await page.evaluate(() => window.__candelaCornell.giUpdateMs));
  }
  const pos1 = await page.evaluate(() => window.__candelaCornell.lightPosition);
  record.legs.animation = { pos0, pos1, updateSamples };
  const moved = Math.hypot(
    pos1[0] - pos0[0], pos1[1] - pos0[1], pos1[2] - pos0[2]);
  if (!(moved > 0.15))
    fail(`light did not move over ~1.2s of animation: ${pos0} -> ${pos1}`);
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
  const redTint = on.floorNearRed[0] - on.floorNearRed[1];
  const greenTint = on.floorNearGreen[1] - on.floorNearGreen[0];
  const centreTint = Math.abs(on.floorCentre[0] - on.floorCentre[1]);
  if (!(redTint >= 12))
    fail(`floor near red wall tint R-G=${redTint} < 12 (${on.floorNearRed})`);
  if (!(greenTint >= 12))
    fail(`floor near green wall tint G-R=${greenTint} < 12 (${on.floorNearGreen})`);
  if (!(centreTint <= Math.min(redTint, greenTint) / 2))
    fail(`floor centre tint ${centreTint} not near-neutral vs edges ${redTint}/${greenTint}`);
  if (!(on.backNearRed[0] - on.backNearRed[1] >= 8))
    fail(`back wall near red tint=${on.backNearRed}`);
  if (!(on.backNearGreen[1] - on.backNearGreen[0] >= 8))
    fail(`back wall near green tint=${on.backNearGreen}`);
  if (!(on.uniqueColors >= 200))
    fail(`unique colors=${on.uniqueColors} < 200 (banding?)`);

  // Leg 2: GI off — tint collapses to direct-only near-neutral.
  await page.click('#gi-toggle');
  await waitFrames(2);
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

  if (pageErrors.length) fail(`page errors: ${pageErrors.join('; ')}`);
} finally {
  await browser.close();
  server.close();
}

record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(`cornell-box-check: ${record.ok ? 'ok' : 'FAILED'}`);
console.log(JSON.stringify(record.legs, null, 2));
if (!record.ok) {
  for (const f of record.failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
