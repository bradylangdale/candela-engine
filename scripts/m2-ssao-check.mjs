#!/usr/bin/env node
// M2-4 headless proof (#145): drives apps/web/m2-ssao-demo.html on
// the WebGL2/SwiftShader lane (Tier 0: flat, no AO pass) and the
// WebGPU/SwiftShader lane (scene + SSAO fullscreen pass). Asserts
// the __lumen contract (frame>=30, drawCalls 2/3, triangles 14/15,
// glError null), and the AO pixel proof: a ground point beside the
// occluder cube is darker than an open ground point on WebGPU,
// while the same pair is uniform on WebGL2 (no AO).
//   node scripts/m2-ssao-check.mjs [--out m2-ssao-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'm2-ssao-check.json';
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };
const server = createServer((req, res) => {
  const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '')));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// 3x3 mean luminance at projected world points (ground y=-0.5).
async function lumAt(page, sample, x, y, z, api) {
  const p = await page.evaluate(([x, y, z]) => window.__lumenProject(x, y, z), [x, y, z]);
  if (!p) return null;
  // GL readPixels rows are bottom-up; WebGPU copyTextureToBuffer rows are top-down.
  const row = api === 'webgl2' ? sample.h - 1 - Math.round(p.y) : Math.round(p.y);
  let sum = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const px = Math.round(p.x) + dx, py = row + dy;
    if (px < 0 || py < 0 || px >= sample.w || py >= sample.h) continue;
    const i = (py * sample.w + px) * 4;
    sum += (sample.px[i] + sample.px[i + 1] + sample.px[i + 2]) / 3; n++;
  }
  return n ? +(sum / n).toFixed(2) : null;
}

async function runLane(browser, api, expectDrawCalls, expectTriangles, timeout) {
  const entry = { api, ok: false, failures: [], lumen: null, proof: null, creviceLum: null, openLum: null, darkening: null };
  const page = await browser.newPage();
  try {
    await page.goto(`${base}/apps/web/m2-ssao-demo.html${api === 'webgpu' ? '?api=webgpu' : ''}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__lumenFrame ?? 0) >= n || Boolean(window.__lumen?.initError), { timeout }, minFrames);
    entry.lumen = await page.evaluate(() => window.__lumen);
    entry.proof = await page.evaluate(() => window.__lumenSSAOProof);
    const L = entry.lumen || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls !== expectDrawCalls) entry.failures.push(`drawCalls=${L.drawCalls} != ${expectDrawCalls}`);
    if (L.triangles !== expectTriangles) entry.failures.push(`triangles=${L.triangles} != ${expectTriangles}`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.ssao !== true) entry.failures.push('ssao flag not set');
    if (entry.proof?.aoPass !== (api === 'webgpu')) entry.failures.push(`aoPass=${entry.proof?.aoPass} for ${api}`);
    if (!L.initError) {
      const sample = await page.evaluate(() => window.__lumenSample());
      entry.creviceLum = await lumAt(page, sample, 0.75, -0.5, 0, api);
      entry.openLum = await lumAt(page, sample, 2.5, -0.5, 0, api);
      if (entry.creviceLum === null || entry.openLum === null)
        entry.failures.push(`projection missed: crevice=${entry.creviceLum} open=${entry.openLum}`);
      else {
        entry.darkening = +(((entry.openLum - entry.creviceLum) / entry.openLum) * 100).toFixed(1);
        if (api === 'webgpu' && entry.darkening < 15) entry.failures.push(`darkening=${entry.darkening}% < 15%`);
        if (api === 'webgl2' && Math.abs(entry.darkening) > 5) entry.failures.push(`webgl2 darkening=${entry.darkening}% > 5% (Tier 0 must be flat)`);
      }
    }
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
let wg;
try { wg = await runLane(webgl2, 'webgl2', 2, 14, timeoutMs); } finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
let wgp;
try { wgp = await runLane(webgpu, 'webgpu', 3, 15, webgpuTimeoutMs); } finally { await webgpu.close(); server.close(); }
const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-ssao-demo.html`, webgl2: wg, webgpu: wgp, ok: wg.ok && wgp.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
