#!/usr/bin/env node
// M2-5 headless proof (#146): drives apps/web/m2-bake-demo.html on
// the WebGL2/SwiftShader lane and the WebGPU/SwiftShader lane.
// Asserts the __candela contract (frame>=30, drawCalls==1,
// triangles==12, glError null, bake flag), the baked manifest
// contract (version 1, 4 probes, 6 cascades, checksum ok, up >
// down irradiance), and the on-disk bake JSON itself (payload
// length + checksum recomputed). No runtime solve: the demo only
// decodes the offline bake.
//   node scripts/m2-bake-check.mjs [--out m2-bake-check.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, REPO_ROOT, serveRepo } from './harness.mjs';

const out = opt('out', 'm2-bake-check.json');
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
// #254 batch 1: shared harness server/opt/pageerror (was own MIME table + server).
const served = await serveRepo();
const base = served.base;

function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (const b of bytes) { hash ^= b; hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash >>> 0;
}
// On-disk bake: manifest shape + payload length + checksum.
function checkBakeJson(entry) {
  try {
    const data = JSON.parse(readFileSync(join(REPO_ROOT, 'apps/web/data/m2-bake.json'), 'utf8'));
    const m = data.manifest;
    if (m.version !== 1) entry.failures.push(`bake.json version=${m.version} != 1`);
    if (m.probeCount !== 4) entry.failures.push(`bake.json probeCount=${m.probeCount} != 4`);
    if (m.probeCap !== 2048) entry.failures.push(`bake.json probeCap=${m.probeCap} != 2048`);
    if (m.cascadeCount !== 6) entry.failures.push(`bake.json cascadeCount=${m.cascadeCount} != 6`);
    if (m.splits.length !== 7) entry.failures.push(`bake.json splits length=${m.splits.length} != 7`);
    const payload = Buffer.from(data.payloadBase64, 'base64');
    if (payload.length !== m.payloadBytes) entry.failures.push(`bake.json payload ${payload.length} != manifest ${m.payloadBytes}`);
    if (fnv1a(payload) !== m.checksum) entry.failures.push('bake.json checksum mismatch');
    entry.bakeJson = { probeCount: m.probeCount, cascadeCount: m.cascadeCount, payloadBytes: payload.length, checksum: m.checksum };
  } catch (e) { entry.failures.push(`bake.json: ${e.message}`); }
}

async function runLane(browser, api, timeout) {
  const entry = { api, ok: false, failures: [], candela: null, bake: null, bakeJson: null };
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  try {
    await page.goto(`${base}/apps/web/m2-bake-demo.html${api === 'webgpu' ? '?api=webgpu' : ''}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    entry.bake = await page.evaluate(() => window.__candelaBake);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.drawCalls !== 1) entry.failures.push(`drawCalls=${L.drawCalls} != 1`);
    if (L.triangles !== 12) entry.failures.push(`triangles=${L.triangles} != 12`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.bake !== true) entry.failures.push('bake flag not set');
    const B = entry.bake || {};
    if (B.version !== 1) entry.failures.push(`__candelaBake version=${B.version} != 1`);
    if (B.probeCount !== 4) entry.failures.push(`__candelaBake probeCount=${B.probeCount} != 4`);
    if (B.cascadeCount !== 6) entry.failures.push(`__candelaBake cascadeCount=${B.cascadeCount} != 6`);
    if (B.checksumOk !== true) entry.failures.push('__candelaBake checksumOk not true');
    const up = B.upIrradiance, down = B.downIrradiance;
    if (!up || !down) entry.failures.push('__candelaBake up/down irradiance missing');
    else if (!(up[0] > down[0] && up[1] > down[1] && up[2] > down[2]))
      entry.failures.push(`up ${up} not > down ${down}`);
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  if (pageErrors.length) entry.failures.push(`pageerror: ${pageErrors.join('; ')}`);
  await page.close();
  checkBakeJson(entry);
  entry.ok = entry.failures.length === 0;
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
let wg;
try { wg = await runLane(webgl2, 'webgl2', timeoutMs); } finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
let wgp;
try { wgp = await runLane(webgpu, 'webgpu', webgpuTimeoutMs); } finally { await webgpu.close(); await served.close(); }
const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-bake-demo.html`, webgl2: wg, webgpu: wgp, ok: wg.ok && wgp.ok };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
