#!/usr/bin/env node
// M2-2 headless proof (#143): drives apps/web/m2-probes-demo.html on
// the WebGL2/SwiftShader lane (default view + ?face=+Y/-Y centre
// means) and the WebGPU/SwiftShader lane (?api=webgpu). Asserts the
// __candela contract (frame>=30, drawCalls==1, triangles==12, glError
// null), that the baked probe's up-irradiance beats down-irradiance
// in JS, and that the rendered +Y face outshines -Y on WebGL2.
//   node scripts/m2-probes-check.mjs [--out m2-probes-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'm2-probes-check.json';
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

async function checkContract(page, entry, timeout = timeoutMs) {
  await page.waitForFunction((n) => window.__candelaFrame >= n, { timeout }, minFrames);
  entry.candela = await page.evaluate(() => window.__candela);
  entry.probe = await page.evaluate(() => window.__candelaProbe);
  const L = entry.candela || {};
  if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
  if (L.drawCalls !== 1) entry.failures.push(`drawCalls=${L.drawCalls} != 1`);
  if (L.triangles !== 12) entry.failures.push(`triangles=${L.triangles} != 12`);
  if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
  if (L.probe !== true) entry.failures.push(`probe flag not set`);
  const up = entry.probe?.upIrradiance, down = entry.probe?.downIrradiance;
  if (!up || !down) entry.failures.push('__candelaProbe missing');
  else if (!(up[0] > down[0] && up[1] > down[1] && up[2] > down[2]))
    entry.failures.push(`up ${up} not > down ${down}`);
}

async function centreMean(page, face) {
  const entry = { face, ok: false, failures: [], meanRGB: null };
  try {
    await page.goto(`${base}/apps/web/m2-probes-demo.html?face=${encodeURIComponent(face)}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction((n) => window.__candelaFrame >= n, { timeout: timeoutMs }, minFrames);
    const L = await page.evaluate(() => window.__candela);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    const sample = await page.evaluate(() => window.__candelaSample());
    const x0 = Math.floor(sample.w * 0.4), x1 = Math.floor(sample.w * 0.6);
    const y0 = Math.floor(sample.h * 0.4), y1 = Math.floor(sample.h * 0.6);
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * sample.w + x) * 4;
      r += sample.px[i]; g += sample.px[i + 1]; b += sample.px[i + 2]; n++;
    }
    entry.meanRGB = [r / n, g / n, b / n].map(v => +v.toFixed(1));
    if (entry.meanRGB[0] + entry.meanRGB[1] + entry.meanRGB[2] <= 30)
      entry.failures.push(`centre too dark: ${entry.meanRGB}`);
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  entry.ok = entry.failures.length === 0;
  return entry;
}

async function runWebGL2(browser) {
  const entry = { ok: false, failures: [], candela: null, probe: null };
  const page = await browser.newPage();
  try {
    await page.goto(`${base}/apps/web/m2-probes-demo.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await checkContract(page, entry);
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  await page.close();
  entry.ok = entry.failures.length === 0;
  const upPage = await browser.newPage(); const up = await centreMean(upPage, '+Y'); await upPage.close();
  const downPage = await browser.newPage(); const down = await centreMean(downPage, '-Y'); await downPage.close();
  const upLum = up.meanRGB ? (up.meanRGB[0] + up.meanRGB[1] + up.meanRGB[2]) / 3 : 0;
  const downLum = down.meanRGB ? (down.meanRGB[0] + down.meanRGB[1] + down.meanRGB[2]) / 3 : 0;
  const contrast = upLum - downLum, contrastOk = contrast >= 12;
  console.log(`+Y/-Y contrast: ${contrast.toFixed(1)} (need >= 12) ${contrastOk ? 'PASS' : 'FAIL'}`);
  return { ...entry, up, down, contrast: +contrast.toFixed(1), contrastOk, ok: entry.ok && up.ok && down.ok && contrastOk };
}

async function runWebGPU(browser) {
  const entry = { ok: false, failures: [], candela: null, probe: null, meanLum: null };
  const page = await browser.newPage();
  try {
    await page.goto(`${base}/apps/web/m2-probes-demo.html?api=webgpu&sample=1`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout: webgpuTimeoutMs }, minFrames);
    await checkContract(page, entry, webgpuTimeoutMs);
    if (!entry.candela?.initError) {
      const sample = await page.evaluate(() => window.__candelaSample());
      let sum = 0, n = 0;
      for (let i = 0; i < sample.px.length; i += 4) {
        if (sample.px[i] === 5 && sample.px[i + 1] === 10 && sample.px[i + 2] === 31) continue;
        sum += (sample.px[i] + sample.px[i + 1] + sample.px[i + 2]) / 3; n++;
      }
      entry.meanLum = +(n ? sum / n / 255 : 0).toFixed(4);
      if (!(entry.meanLum > 0.02)) entry.failures.push(`meanLum=${entry.meanLum} <= 0.02`);
    }
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
let wg;
try { wg = await runWebGL2(webgl2); } finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
let wgp;
try { wgp = await runWebGPU(webgpu); } finally { await webgpu.close(); server.close(); }
const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-probes-demo.html`, webgl2: wg, webgpu: wgp, ok: wg.ok && wgp.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
