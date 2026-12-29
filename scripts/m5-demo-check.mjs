#!/usr/bin/env node
// M5 demo proof (#202): drives apps/web/m5-demo.html on the
// WebGL2/SwiftShader launch profile (scripts/harness.mjs) and
// asserts the __candelaM5 contract plus the real UI flow Brady
// asked for: default script drops a physics box that falls and
// settles on the ground, the Python-driven light
// animates, editing the script + Re-run changes the scene without
// stacking the previous run's boxes, a bad script surfaces an
// error on the page, and Reset restores the default.
//   node scripts/m5-demo-check.mjs [--out m5-demo-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'm5-demo-check.json';
const timeoutMs = 120000; // Pyodide CDN load is the long pole
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.py': 'text/plain', '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  const reqPath = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '');
  const path = normalize(join(root, reqPath));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const record = { url: `${base}/apps/web/m5-demo.html`, ok: false, failures: [], report: null, ui: {} };
const fail = (msg) => record.failures.push(msg);

const browser = await puppeteer.launch(launchOptions('webgl2'));
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
  // Offline/sandboxed runners: CANDELA_PYODIDE_DIR points at a local
  // pyodide@0.27.4 npm package; CDN requests are served from it
  // (identical files/version). Unset in CI — real CDN there.
  const pyodideDir = process.env.CANDELA_PYODIDE_DIR;
  if (pyodideDir) {
    record.pyodideSource = 'local-dir';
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
  await page.goto(record.url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForFunction(() => window.__candelaM5 !== undefined, { timeout: timeoutMs });
  record.report = await page.evaluate(() => window.__candelaM5);
  const r = record.report ?? {};
  if (r.ok !== true) fail(`ok=${r.ok} error=${r.error}`);
  if (r.lane !== 'webgl2') fail(`lane=${r.lane} != webgl2`);
  if (!(typeof r.loadMs === 'number' && r.loadMs > 0)) fail(`loadMs=${r.loadMs}`);
  if (!r.version) fail('version missing');
  if (r.boxCount !== 1) fail(`default boxCount=${r.boxCount} != 1`);
  if (r.boxes?.[0]?.kind !== 'box') fail(`default box kind=${r.boxes?.[0]?.kind}`);
  if (r.bodyCount !== 2) fail(`default bodyCount=${r.bodyCount} != 2 (floor+box)`);
  if (!(r.physics?.startY >= 2)) fail(`physics startY=${r.physics?.startY} (box should drop from height)`);
  if (r.physics?.fell !== true) fail('physics box did not fall');
  if (r.physics?.settled !== true) fail(`physics box did not settle: ${JSON.stringify(r.physics)}`);
  if (r.physics?.rotated !== true) fail(`physics box did not rotate/tumble: ${JSON.stringify(r.physics)}`);
  if (!(Math.abs(r.physics?.restY) < 0.08)) fail(`physics restY=${r.physics?.restY} != ~0 (ground)`);
  if (r.lightMoved !== true) fail('light did not move across ticks');
  if (!r.errorCase) fail('deliberate error leg did not surface');
  if (!(r.drawCalls >= 3)) fail(`drawCalls=${r.drawCalls} < 3 (ground+box+marker)`);

  // Pixels: ground + lit box + marker must actually draw.
  const pixels = await page.evaluate(async () => {
    if (!window.__candelaSample) return null;
    const { px } = await window.__candelaSample();
    let nonBg = 0;
    for (let i = 0; i < px.length; i += 4)
      if (px[i] > 25 || px[i + 1] > 25 || px[i + 2] > 35) nonBg++;
    return nonBg;
  });
  record.canvasNonBgPixels = pixels;
  if (!(typeof pixels === 'number' && pixels >= 500))
    fail(`canvas non-background pixels=${pixels} < 500`);

  // Shadow leg (#250): paired on/off samples a frame apart; the
  // darkened footprint is the physics box's ground shadow under
  // the Python-driven light. Draw calls carry +6 cube faces.
  const shadow = await page.evaluate(async () => {
    const wait2 = () => new Promise((res) =>
      requestAnimationFrame(() => requestAnimationFrame(res)));
    window.__candelaM5SetShadows(true);
    await wait2();
    const on = await window.__candelaSample();
    window.__candelaM5SetShadows(false);
    await wait2();
    const off = await window.__candelaSample();
    window.__candelaM5SetShadows(true);
    let shadowPx = 0;
    for (let i = 0; i < on.px.length; i += 4) {
      const drop = (off.px[i] + off.px[i + 1] + off.px[i + 2])
        - (on.px[i] + on.px[i + 1] + on.px[i + 2]);
      if (drop > 60) shadowPx++;
    }
    return { shadowPx, shadowsOn: window.__candelaM5?.shadowsOn };
  });
  record.pointShadow = shadow;
  if (!(shadow.shadowPx > 1000))
    fail(`M5 shadow footprint=${shadow.shadowPx}px <= 1000`);
  if (!(r.drawCalls >= 9))
    fail(`drawCalls=${r.drawCalls} < 9 (ground+box+marker+6 shadow faces)`);

  // UI leg 1: edit the script to two boxes, click Re-run.
  const twoBoxes = [
    'candela.scene.spawn("box", position=(-1.4, 0.0, 0.0))',
    'candela.scene.spawn("box", position=(1.4, 0.5, 0.0))',
    'candela.light.set_color((0.4, 0.7, 1.0))',
    'candela.light.set_position((0.0, 3.0, 2.0))',
    'candela.light.set_intensity(2.5)',
    'print("two boxes now")',
  ].join('\n');
  const runCountBefore = await page.evaluate(() => window.__candelaM5.runCount);
  await page.evaluate((src) => { document.querySelector('#script').value = src; }, twoBoxes);
  await page.click('#run');
  await page.waitForFunction(
    (n) => window.__candelaM5.runCount > n && window.__candelaM5.boxCount === 2,
    { timeout: 30000 }, runCountBefore);
  record.ui.afterEdit = await page.evaluate(() => ({
    boxCount: window.__candelaM5.boxCount,
    positions: window.__candelaM5.boxes.map((b) => b.position),
    status: document.querySelector('#status').textContent,
    output: document.querySelector('#pyout').textContent,
  }));
  if (JSON.stringify(record.ui.afterEdit.positions) !== '[[-1.4,0,0],[1.4,0.5,0]]')
    fail(`edited positions=${JSON.stringify(record.ui.afterEdit.positions)}`);
  const afterEditBodies = await page.evaluate(() => window.__candelaM5.bodyCount);
  if (afterEditBodies !== 0)
    fail(`edit run left physics bodies behind: bodyCount=${afterEditBodies} != 0`);
  if (!record.ui.afterEdit.output.includes('two boxes now'))
    fail(`print output not shown: ${record.ui.afterEdit.output}`);

  // UI leg 2: re-run the same script — no stacking.
  const runCount2 = await page.evaluate(() => window.__candelaM5.runCount);
  await page.click('#run');
  await page.waitForFunction(
    (n) => window.__candelaM5.runCount > n, { timeout: 30000 }, runCount2);
  record.ui.afterRerunBoxCount = await page.evaluate(() => window.__candelaM5.boxCount);
  if (record.ui.afterRerunBoxCount !== 2)
    fail(`re-run stacked boxes: boxCount=${record.ui.afterRerunBoxCount} != 2`);

  // UI leg 3: bad script surfaces an error, page keeps running.
  await page.evaluate(() => {
    document.querySelector('#script').value = "raise ValueError('ui boom')";
  });
  await page.click('#run');
  await page.waitForFunction(
    () => document.querySelector('#pyout').textContent.includes('ui boom'),
    { timeout: 30000 });
  record.ui.errorShown = await page.evaluate(() => ({
    status: document.querySelector('#status').textContent,
    lastError: window.__candelaM5.lastError,
    frame: window.__candelaM5.frame,
  }));
  if (!String(record.ui.errorShown.lastError).includes('ui boom'))
    fail(`lastError=${record.ui.errorShown.lastError}`);

  // UI leg 4: Reset restores the default script; its physics box
  // drops and settles again (bodies cleared, not stacked).
  const runCount4 = await page.evaluate(() => window.__candelaM5.runCount);
  await page.click('#reset-script');
  await page.waitForFunction(
    (n) => window.__candelaM5.runCount > n && window.__candelaM5.boxCount === 1
      && window.__candelaM5.bodyCount === 2 && window.__candelaM5.physics.settled
      && window.__candelaM5.lastError === null,
    { timeout: 30000 }, runCount4);
  record.ui.afterResetBoxCount = await page.evaluate(() => window.__candelaM5.boxCount);

  if (pageErrors.length) fail(`pageerror: ${pageErrors.join(' | ')}`);
} finally {
  await browser.close();
  server.close();
}
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify({ ok: record.ok, failures: record.failures, canvasNonBgPixels: record.canvasNonBgPixels, ui: record.ui }));
process.exit(record.ok ? 0 : 1);
