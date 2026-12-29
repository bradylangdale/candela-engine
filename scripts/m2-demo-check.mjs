#!/usr/bin/env node
// M2 Demo headless proof (#154): drives apps/web/m2-demo.html on the
// WebGL2/SwiftShader lane and the WebGPU/SwiftShader-Vulkan lane.
// Asserts the __candela contract (frame>=30, drawCalls 8 WebGL2 /
// 9 WebGPU counted by the engine: 2 scene + 6 cascade [+1 AO],
// triangles 98 WebGL2 / 99 WebGPU, glError null, ibl/probe/csm/bake flags,
// ssao only on WebGPU), the decoded bake manifest (version 1, 4
// probes, 6 cascades, checksum ok, up > down), and that a sample
// pixel readback actually contains non-background colour.
//   node scripts/m2-demo-check.mjs [--out m2-demo-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'm2-demo-check.json';
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json' };
const server = createServer((req, res) => {
  const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '')));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

async function runLane(browser, api, timeout) {
  const entry = { api, ok: false, failures: [], candela: null, bake: null, sample: null };
  const page = await browser.newPage();
  try {
    await page.goto(`${base}/apps/web/m2-demo.html${api === 'webgpu' ? '?api=webgpu&sample=1' : ''}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    entry.bake = await page.evaluate(() => window.__candelaBake ?? null);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    const expectDraws = api === 'webgpu' ? 9 : 8;
    if (L.drawCalls !== expectDraws) entry.failures.push(`drawCalls=${L.drawCalls} != ${expectDraws}`);
    const tris = api === 'webgpu' ? 99 : 98;
    if (L.triangles !== tris) entry.failures.push(`triangles=${L.triangles} != ${tris}`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.ibl !== true) entry.failures.push('ibl flag not set');
    if (L.probe !== true) entry.failures.push('probe flag not set');
    if (L.csm !== true) entry.failures.push('csm flag not set');
    if (L.bake !== true) entry.failures.push('bake flag not set');
    if (L.ssao !== (api === 'webgpu')) entry.failures.push(`ssao=${L.ssao} (expected ${api === 'webgpu'})`);
    const B = entry.bake || {};
    if (B.version !== 1) entry.failures.push(`__candelaBake version=${B.version} != 1`);
    if (B.probeCount !== 4) entry.failures.push(`__candelaBake probeCount=${B.probeCount} != 4`);
    if (B.cascadeCount !== 6) entry.failures.push(`__candelaBake cascadeCount=${B.cascadeCount} != 6`);
    if (B.checksumOk !== true) entry.failures.push('__candelaBake checksumOk not true');
    const up = B.upIrradiance, down = B.downIrradiance;
    if (!up || !down) entry.failures.push('__candelaBake up/down irradiance missing');
    else if (!(up[0] > down[0] && up[1] > down[1] && up[2] > down[2]))
      entry.failures.push(`up ${up} not > down ${down}`);
    const sample = await page.evaluate(() => window.__candelaSample());
    entry.sample = { w: sample.w, h: sample.h, pixels: Math.floor(sample.px.length / 4) };
    let bright = 0;
    for (let i = 0; i < sample.px.length; i += 4)
      if (sample.px[i] > 40 || sample.px[i + 1] > 40 || sample.px[i + 2] > 40) bright++;
    entry.sample.brightPixels = bright;
    if (bright < 100) entry.failures.push(`bright pixels=${bright} < 100 (scene not rendering?)`);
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
const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-demo.html`, webgl2: wg, webgpu: wgp, ok: wg.ok && wgp.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
