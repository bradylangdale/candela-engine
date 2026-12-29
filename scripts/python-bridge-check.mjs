#!/usr/bin/env node
// M4-1 (#176) headless proof: drives apps/web/python-bridge.html on the
// WebGL2/SwiftShader launch profile (scripts/harness.mjs) and asserts
// the __candelaPython contract: Pyodide loaded headless with worker +
// end-to-end loadMs and version, a Python script spawned a box, moved
// it to [1.5, 0, 0] and rotated it 45° on Y (read back, not literal),
// load hook ran exactly once across two loads, and a script error
// surfaced as a bridge error with the worker still answering after.
//   node scripts/python-bridge-check.mjs [--out python-bridge-check.json]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'python-bridge-check.json');
const timeoutMs = 120000; // Pyodide CDN load is the long pole
// #244 S2/S6: shared harness server (was own MIME table + server).
const served = await serveRepo();
const base = served.base;

const record = { url: `${base}/apps/web/python-bridge.html`, ok: false, failures: [], report: null };
const fail = (msg) => record.failures.push(msg);

const browser = await puppeteer.launch(launchOptions('webgl2'));
try {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  // Offline/sandboxed runners: CANDELA_PYODIDE_DIR points at a local
  // pyodide npm package; CDN requests are served from it (#217).
  const pyodideDir = process.env.CANDELA_PYODIDE_DIR;
  if (pyodideDir) {
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      const prefix = 'https://cdn.jsdelivr.net/pyodide/v0.27.4/full/';
      if (url.startsWith(prefix)) {
        const file = join(pyodideDir, url.slice(prefix.length).split(/[?#]/)[0]);
        if (existsSync(file)) {
          const type = file.endsWith('.wasm') ? 'application/wasm'
            : file.endsWith('.json') ? 'application/json'
            : file.endsWith('.zip') ? 'application/zip'
            : 'text/javascript';
          req.respond({ status: 200, contentType: type, headers: { 'Access-Control-Allow-Origin': '*' }, body: readFileSync(file) });
          return;
        }
      }
      req.continue();
    });
  }
  await page.goto(`${base}/apps/web/python-bridge.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForFunction(() => window.__candelaPython !== undefined, { timeout: timeoutMs });
  record.report = await page.evaluate(() => window.__candelaPython);
  const r = record.report ?? {};
  if (r.ok !== true) fail(`ok=${r.ok} (error=${r.error ?? 'none'})`);
  if (!(typeof r.loadMs === 'number' && r.loadMs > 0)) fail(`loadMs=${r.loadMs}`);
  if (!(typeof r.endToEndMs === 'number' && r.endToEndMs > 0)) fail(`endToEndMs=${r.endToEndMs}`);
  if (!r.version) fail('version missing');
  if (r.spawnCount !== 1) fail(`spawnCount=${r.spawnCount} != 1`);
  if (JSON.stringify(r.finalPosition) !== '[1.5,0,0]') fail(`finalPosition=${JSON.stringify(r.finalPosition)} != [1.5,0,0]`);
  if (r.finalRotation?.[1] !== 45) fail(`finalRotation=${JSON.stringify(r.finalRotation)} != rotY 45`);
  if (r.loadHookCount !== 1) fail(`loadHookCount=${r.loadHookCount} != 1`);
  if (r.loadHookSkipped !== true) fail('second load was not skipped');
  if (!r.errorCase) fail('error case did not surface');
  // M4-2 (#177): physics.add_body fixed floor + falling sphere, collision
  // and contact-force events fired, position read back after fixed steps.
  if (!r.physics) fail('physics report missing');
  else {
    if (Math.abs((r.physics.ball?.[0] ?? 99)) > 0.01) fail(`physics ball x=${r.physics.ball?.[0]} != 0`);
    if (!(r.physics.ball?.[1] > -0.55 && r.physics.ball?.[1] < -0.25)) fail(`physics ball y=${r.physics.ball?.[1]} not settled ~-0.4 (floor top -0.9 + r 0.5, #217 real Rapier)`);
    if (Math.abs((r.physics.vel?.[1] ?? 99)) > 0.2) fail(`physics ball vel y=${r.physics.vel?.[1]} not settled`);
    if (!r.physics.events?.some((e) => e.type === 'collision')) fail('no collision event');
    if (!r.physics.events?.some((e) => e.type === 'contact-force')) fail('no contact-force event');
  }
  if (r.inputHandlerCount !== 1) fail(`inputHandlerCount=${r.inputHandlerCount} != 1`);
  if (r.tickCount !== 2) fail(`tickCount=${r.tickCount} != 2`);
  if (!(typeof r.tickOverheadMs === 'number' && r.tickOverheadMs >= 0)) fail(`tickOverheadMs=${r.tickOverheadMs}`);
  // #244 S6: wall-clock budget gets the #228 bounded-retry pattern —
  // one reload/re-measure before failing, both values recorded. A
  // genuinely slow tick fails twice; a loaded runner fails once.
  let tickOverheadMs = r.tickOverheadMs;
  if (!(tickOverheadMs < 25)) {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => window.__candelaPython !== undefined, { timeout: timeoutMs });
    const retry = await page.evaluate(() => window.__candelaPython);
    record.tickRetry = { first: tickOverheadMs, second: retry?.tickOverheadMs };
    tickOverheadMs = retry?.tickOverheadMs;
  }
  if (!(tickOverheadMs < 25)) fail(`tickOverheadMs=${tickOverheadMs} >= 25ms budget after retry (#217: tick now steps real Rapier)`);
  // Canvas readback: the drawn box must be present (non-background pixels).
  const pixels = await page.evaluate(async () => {
    // Engine renderer canvas (#204): read back via renderer.sample(),
    // not a 2d context (getContext('2d') is null on a WebGL canvas).
    if (!window.__candelaSample) return 0;
    const { px } = await window.__candelaSample();
    let nonBg = 0;
    for (let i = 0; i < px.length; i += 4)
      if (px[i] > 25 || px[i + 1] > 25 || px[i + 2] > 35) nonBg++;
    return nonBg;
  });
  record.canvasNonBgPixels = pixels;
  if (pixels < 100) fail(`canvas non-background pixels=${pixels} < 100`);
  if (pageErrors.length) fail(`pageerror: ${pageErrors.join(' | ')}`);
} finally {
  await browser.close();
  await served.close();
}
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify({ ok: record.ok, failures: record.failures, report: record.report }));
process.exit(record.ok ? 0 : 1);
