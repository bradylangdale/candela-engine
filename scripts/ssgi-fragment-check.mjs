#!/usr/bin/env node
// SSGI fragment-pass proof (#414): Cornell demo, probe GI OFF so
// the screen-space detail term is isolated (composite contract:
// SSGI gathers already-lit colour, never re-adds the probe
// term). Legs per lane:
//   1. SSGI off baseline: floor tints near red/green walls ~0.
//   2. SSGI on: red/green bleed appears in named floor regions,
//      bounded above (no gain inflation) and centre stays
//      near-neutral (halo check).
//   3. Negative control: ?ssgiIntensity=0 must reproduce the
//      off baseline (march contributes nothing).
//   node scripts/ssgi-fragment-check.mjs [--api webgl2|webgpu] [--out f.json]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import {
  collectPageErrors, launchOptions, opt, serveRepo,
} from './harness.mjs';

const api = opt('api', 'webgl2');
const out = opt('out', 'ssgi-fragment-check.json');
const served = await serveRepo();
const base = served.base;
const record = { api, ok: false, failures: [], legs: {} };
const fail = (m) => record.failures.push(m);
const POINTS = {
  floorNearRed: [-1.65, 0.02, 0.9],
  floorCentre: [0, 0.02, 0.9],
  floorNearGreen: [1.65, 0.02, 0.9],
};

const browser = await puppeteer.launch(
  launchOptions(api === 'webgpu' ? 'webgpu-vulkan' : 'webgl2'));
try {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  const settle = async () => {
    const v = await page.evaluate(() => window.__candelaCornell.version);
    await page.waitForFunction(
      (t) => window.__candelaCornell.version >= t,
      { timeout: 90000, polling: 100 }, v + 12);
  };
  const load = async (query) => {
    await page.goto(
      `${base}/apps/web/cornell-box-demo.html?sample=1&api=${api}&animate=0${query}`,
      { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(
      () => window.__candelaCornell?.ok === true,
      { timeout: 120000, polling: 100 });
    await page.evaluate(() => {
      window.__candelaCornellSetLight(0, 2.85, 0);
      document.querySelector('#gi-toggle').click();
    });
    await settle();
  };
  const sample = () => page.evaluate(async (pts) => {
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
    return result;
  }, POINTS);
  const tints = (s) => ({
    red: s.floorNearRed[0] - s.floorNearRed[1],
    green: s.floorNearGreen[1] - s.floorNearGreen[0],
    centre: Math.abs(s.floorCentre[0] - s.floorCentre[1]),
  });

  await load('');
  const off = await sample();
  record.legs.off = { sample: off, tints: tints(off) };

  await page.evaluate(() => window.__candelaCornellSetSsgi(true));
  await settle();
  const on = await sample();
  record.legs.on = { sample: on, tints: tints(on) };
  const dRed = record.legs.on.tints.red - record.legs.off.tints.red;
  const dGreen = record.legs.on.tints.green - record.legs.off.tints.green;
  record.legs.delta = { dRed, dGreen };
  if (!(dRed >= 4)) fail(`SSGI red bleed delta R-G=${dRed} < 4 (on=${on.floorNearRed} off=${off.floorNearRed})`);
  if (!(dRed <= 60)) fail(`SSGI red bleed delta R-G=${dRed} > 60 (over-strength)`);
  if (!(dGreen >= 4)) fail(`SSGI green bleed delta G-R=${dGreen} < 4 (on=${on.floorNearGreen} off=${off.floorNearGreen})`);
  if (!(dGreen <= 60)) fail(`SSGI green bleed delta G-R=${dGreen} > 60 (over-strength)`);
  if (!(record.legs.on.tints.centre <= 25))
    fail(`SSGI centre tint=${record.legs.on.tints.centre} > 25 (halo)`);

  await load('&ssgi=1&ssgiIntensity=0');
  const zero = await sample();
  record.legs.zero = { sample: zero, tints: tints(zero) };
  const zRed = Math.abs(record.legs.zero.tints.red - record.legs.off.tints.red);
  const zGreen = Math.abs(record.legs.zero.tints.green - record.legs.off.tints.green);
  if (!(zRed <= 3 && zGreen <= 3))
    fail(`negative control: intensity-0 tints differ from off by red=${zRed} green=${zGreen} (>3)`);

  if (pageErrors.length) fail(`page errors: ${pageErrors.join('; ')}`);
} finally {
  await browser.close();
  await served.close();
}
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(`ssgi-fragment-check (${api}): ${record.ok ? 'ok' : 'FAILED'} ` +
  JSON.stringify(record.legs.delta ?? {}));
for (const f of record.failures) console.log('  FAIL', f);
process.exit(record.ok ? 0 : 1);
