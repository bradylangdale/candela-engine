#!/usr/bin/env node
// Tumbling Box Playground headless proof (#229): drives
// apps/web/tumbling-box-demo.html against a plain static server
// (WebGL2/SwiftShader). Asserts the visible behaviour a human checks:
// box rotates during the fall, settles/sleeps, joint modes constrain
// (jointCount + held height), Add a box raises bodyCount, and the
// gravity/bounciness/friction sliders change live readbacks.
//   node scripts/tumbling-box-check.mjs [--out tumbling-box-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'tumbling-box-check.json';
const timeoutMs = 60000;
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  let path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '')));
  if (existsSync(path) && statSync(path).isDirectory()) {
    const idx = join(path, 'index.html');
    if (existsSync(idx)) path = idx;
  }
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await puppeteer.launch(launchOptions('webgl2', process.env.CHROME_PATH));
const entry = { api: 'webgl2', ok: false, failures: [], lumen: null, sample: null };
const page = await browser.newPage();
try {
  await page.goto(`${base}/apps/web/tumbling-box-demo.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForFunction(() => (window.__lumen?.frame ?? 0) >= 5 && window.__lumen?.box, { timeout: timeoutMs });

  // Rotation during the fall: capture euler early, then confirm it moved.
  const early = await page.evaluate(() => window.__lumen.box);
  await new Promise((r) => setTimeout(r, 700));
  const mid = await page.evaluate(() => window.__lumen.box);
  const eulerDelta = Math.max(...mid.eulerDeg.map((v, i) => Math.abs(v - early.eulerDeg[i])));
  if (!(eulerDelta > 1)) entry.failures.push(`euler delta during fall=${eulerDelta.toFixed(2)}° <= 1°`);
  if (!(Math.abs(mid.angvel[0]) > 0.1 || mid.speed > 0.5)) entry.failures.push(`no motion mid-fall: angvel=${JSON.stringify(mid.angvel)} speed=${mid.speed}`);

  // Settle/sleep: wait until the box reports settled (or sleeping).
  await page.waitForFunction(() => window.__lumen?.box?.state === 'settled', { timeout: 20000 }).catch(() => {});
  const settled = await page.evaluate(() => window.__lumen.box);
  if (settled.state !== 'settled') entry.failures.push(`box state=${settled.state} after 20s (speed=${settled.speed}, y=${settled.position[1]})`);
  if (settled.position[1] > 0.45) entry.failures.push(`settled box y=${settled.position[1].toFixed(2)} — not resting on floor`);

  // Joint modes: each non-none mode must create exactly one live joint
  // and hold the box above the floor briefly after the re-drop.
  for (const mode of ['revolute', 'spring', 'rope']) {
    await page.evaluate((m) => document.querySelector(`[data-joint="${m}"]`).click(), mode);
    await new Promise((r) => setTimeout(r, 450));
    const l = await page.evaluate(() => window.__lumen);
    if (l.jointCountLive !== 1) entry.failures.push(`joint mode ${mode}: jointCount=${l.jointCountLive} != 1`);
    if (l.box && l.box.position[1] <= 0.8) entry.failures.push(`joint mode ${mode}: box already on floor (y=${l.box.position[1].toFixed(2)}) — not constrained`);
  }
  await page.evaluate(() => document.querySelector('[data-joint="none"]').click());
  await new Promise((r) => setTimeout(r, 300));
  const noneL = await page.evaluate(() => window.__lumen);
  if (noneL.jointCountLive !== 0) entry.failures.push(`joint none: jointCount=${noneL.jointCountLive} != 0`);

  // Add a box raises bodyCount; Clear removes extras.
  const before = (await page.evaluate(() => window.__lumen)).bodyCount;
  await page.evaluate(() => document.getElementById('addBox').click());
  await new Promise((r) => setTimeout(r, 300));
  const afterAdd = (await page.evaluate(() => window.__lumen)).bodyCount;
  if (afterAdd !== before + 1) entry.failures.push(`add-box: bodyCount ${before} -> ${afterAdd}`);
  await page.evaluate(() => document.getElementById('clear').click());
  await new Promise((r) => setTimeout(r, 300));
  const afterClear = (await page.evaluate(() => window.__lumen)).bodyCount;
  if (afterClear >= afterAdd) entry.failures.push(`clear: bodyCount ${afterAdd} -> ${afterClear}`);

  // Sliders change live readbacks (re-drop first: Clear removed the main box).
  await page.evaluate(() => document.getElementById('dropAgain').click());
  await new Promise((r) => setTimeout(r, 300));
  await page.evaluate(() => {
    const set = (id, v) => { const el = document.getElementById(id); el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    set('gravity', 20); set('restitution', 0.9); set('friction', 0.1);
  });
  await new Promise((r) => setTimeout(r, 300));
  const l = await page.evaluate(() => window.__lumen);
  if (Math.abs(l.gravity[1] + 20) > 0.01) entry.failures.push(`gravity slider: world gravity=${JSON.stringify(l.gravity)} != [0,-20,0]`);
  if (Math.abs(l.box.restitution - 0.9) > 0.01) entry.failures.push(`bounciness slider: box restitution=${l.box.restitution} != 0.9`);
  if (Math.abs(l.box.friction - 0.1) > 0.01) entry.failures.push(`friction slider: box friction=${l.box.friction} != 0.1`);

  // Contract + pixel proof.
  await page.waitForFunction(() => (window.__lumen?.frame ?? 0) >= 30, { timeout: timeoutMs });
  entry.lumen = await page.evaluate(() => window.__lumen);
  const L = entry.lumen;
  if (!(L.frame >= 30)) entry.failures.push(`frame=${L.frame} < 30`);
  if (!L.ok) entry.failures.push(`ok=${L.ok} glError=${L.glError}`);
  if (L.drawCalls >= 100) entry.failures.push(`drawCalls=${L.drawCalls} >= 100`);
  if (!(L.stepCount > 0)) entry.failures.push(`stepCount=${L.stepCount}`);
  if (!Number.isFinite(L.fps)) entry.failures.push(`fps=${L.fps}`);
  if (L.initError) entry.failures.push(`initError=${L.initError}`);
  await new Promise((r) => setTimeout(r, 500));
  const sample = await page.evaluate(() => window.__lumenSample());
  entry.sample = { w: sample.w, h: sample.h, pixels: Math.floor(sample.px.length / 4) };
  let bright = 0;
  for (let i = 0; i < sample.px.length; i += 4)
    if (sample.px[i] > 40 || sample.px[i + 1] > 40 || sample.px[i + 2] > 40) bright++;
  entry.sample.brightPixels = bright;
  if (bright < 20) entry.failures.push(`bright pixels=${bright} < 20 (boxes not rendering?)`);
} catch (e) {
  entry.failures.push(`exception: ${e.message}`);
} finally {
  await browser.close(); server.close();
}
entry.ok = entry.failures.length === 0;
const record = { when: new Date().toISOString(), url: `${base}/apps/web/tumbling-box-demo.html`, webgl2: entry, ok: entry.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
