#!/usr/bin/env node
// M3 Demo headless proof (#169): drives apps/web/physics-demo.html on the
// WebGL2/SwiftShader lane and the WebGPU/SwiftShader-Vulkan lane.
// Asserts the __candela contract (frame>=30, drawCalls<100, segments>0,
// stepCount>0, bodyCount>=6, jointCount>=1, eventCount>0, glError null,
// fps reported) and that a sample readback contains non-background colour.
//   node scripts/m3-demo-check.mjs [--out m3-demo-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'm3-demo-check.json';
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  // Strict static hosting, GitHub Pages parity: serve only exact
  // files, no extensionless `.js`/`/index.js` resolution (#187 —
  // the old fallback masked vendored Rapier's extensionless imports
  // in CI while Pages 404'd them).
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

async function runLane(browser, api, timeout) {
  const entry = { api, ok: false, failures: [], candela: null, sample: null };
  const page = await browser.newPage();
  try {
    await page.goto(`${base}/apps/web/physics-demo.html${api === 'webgpu' ? '?api=webgpu&sample=1' : ''}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candela?.frame ?? 0) >= n && (window.__candela?.eventCount ?? 0) > 0, { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls >= 100) entry.failures.push(`drawCalls=${L.drawCalls} >= 100`);
    if (!(L.segments > 0)) entry.failures.push(`segments=${L.segments}`);
    if (!(L.stepCount > 0)) entry.failures.push(`stepCount=${L.stepCount}`);
    if (L.bodyCount < 6) entry.failures.push(`bodyCount=${L.bodyCount} < 6`);
    if (L.jointCount < 1) entry.failures.push(`jointCount=${L.jointCount} < 1`);
    if (!(L.eventCount > 0)) entry.failures.push(`eventCount=${L.eventCount}`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (!Number.isFinite(L.fps)) entry.failures.push(`fps=${L.fps}`);
    if (L.initError) entry.failures.push(`initError=${L.initError}`);
    await new Promise((r) => setTimeout(r, 500)); // let a frame present before sampling
    // Use __candelaSample on both lanes: an element screenshot of the
    // WebGPU canvas comes back white (bright trap — white counts as
    // bright), while the readback proves debug lines actually drew.
    const sample = await page.evaluate(() => window.__candelaSample());
    entry.sample = { w: sample.w, h: sample.h, pixels: Math.floor(sample.px.length / 4) };
    let bright = 0;
    for (let i = 0; i < sample.px.length; i += 4)
      if (sample.px[i] > 40 || sample.px[i + 1] > 40 || sample.px[i + 2] > 40) bright++;
    entry.sample.brightPixels = bright;
    if (bright < 20) entry.failures.push(`bright pixels=${bright} < 20 (debug lines not rendering?)`);
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2', process.env.CHROME_PATH));
let wg;
try { wg = await runLane(webgl2, 'webgl2', timeoutMs); } finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan', process.env.CHROME_PATH));
let wgp;
try { wgp = await runLane(webgpu, 'webgpu', webgpuTimeoutMs); } finally { await webgpu.close(); server.close(); }
const record = { when: new Date().toISOString(), url: `${base}/apps/web/physics-demo.html`, webgl2: wg, webgpu: wgp, ok: wg.ok && wgp.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
