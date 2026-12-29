#!/usr/bin/env node
// #195 (M5-2) Tauri desktop proof: no second renderer, no demo fork.
//   1. Stage the exact frontendDist tree (scripts/stage-tauri-dist.mjs)
//      and assert tauri.conf.json build.frontendDist resolves to it,
//      the main window url is the unchanged demo.html, and the staged
//      tree carries demo.html + m4-demo.html + the sibling assets
//      (suzanne.gltf/Suzanne.bin, physics-sandbox.py,
//      light-playground.py) the pages fetch relative to themselves.
//   2. No demo copy under apps/desktop outside the generated dist/.
//   3. Serve ONLY the staged dist tree (never the repo root — serving
//      the root masked the sibling 404s on head c7312f5) and load
//      /demo.html + /m4-demo.html at their bundled paths. demo must
//      paint with the __candela contract (frame>=30, fps>0,
//      drawCalls===4, triangles===3952, ok===true) and m4 must report
//      __candelaPython ok with warm Pyodide <2s, bodies moving/colliding,
//      light ticks/toggles, reload handler count 1, and no 404s
//      (except demo's first-try ../../packages/... .gltf/.bin misses,
//      which the sibling fallback then resolves — triangles prove it).
//      Records demo startup (goto -> frame 30) and Pyodide warm load.
//   node scripts/tauri-check.mjs [--out tauri-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';
import { stageDist } from './stage-tauri-dist.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'tauri-check.json';
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const srcTauri = join(root, 'apps', 'desktop', 'src-tauri');
const dist = stageDist(root);
const record = { ok: false, failures: [], config: null, candela: null, python: null,
  startupMs: null, pyodideWarmMs: null, dist };
const fail = (msg) => record.failures.push(msg);

// 1. Config + staged tree
const conf = JSON.parse(readFileSync(join(srcTauri, 'tauri.conf.json'), 'utf8'));
record.config = conf;
const resolved = resolve(srcTauri, conf.build?.frontendDist ?? '');
if (!conf.build?.frontendDist) fail('tauri.conf.json: build.frontendDist missing');
if (normalize(resolved) !== normalize(dist))
  fail(`frontendDist resolves to ${resolved}, expected staged dist ${dist}`);
for (const f of ['demo.html', 'm4-demo.html', 'suzanne.gltf', 'Suzanne.bin',
  'physics-sandbox.py', 'light-playground.py'])
  if (!existsSync(join(dist, f))) fail(`staged dist missing ${f}`);
const win = conf.app?.windows?.[0];
if (win?.url !== 'demo.html') fail(`main window url=${win?.url}, expected demo.html`);

// 2. No duplicated demo code under apps/desktop outside dist/
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? (['target', 'node_modules', 'dist'].includes(e.name) ? [] : walk(join(d, e.name)))
    : [join(d, e.name)]);
for (const f of walk(join(root, 'apps', 'desktop'))) {
  if (/(^|\/)demo\.html$/.test(f) || /(^|\/)shared\.js$/.test(f) || /(^|\/)m4-demo\.html$/.test(f))
    fail(`duplicated demo file in shell: ${f}`);
}

// 3. Exact-tree headless proof. Serve only dist; every request outside
// it is a 404 by construction, so a page that still passes is reading
// exactly what the bundle ships.
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.css': 'text/css', '.gltf': 'application/json',
  '.bin': 'application/octet-stream', '.py': 'text/plain', '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  const path = normalize(join(dist, p));
  if (!path.startsWith(dist) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const chromeCandidates = [process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p)) ?? undefined;
const badRequests = [];
const isFatalRequest = (u) => {
  const pathOnly = u.split(/[?#]/)[0];
  return !/\.(gltf|bin)$/.test(pathOnly) && !pathOnly.endsWith('favicon.ico');
};
try {
  const browser = await puppeteer.launch(launchOptions('webgl2', chromePath));
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => fail(`demo pageerror: ${e.message}`));
    page.on('requestfailed', (r) => { if (r.url().startsWith(base) && isFatalRequest(r.url())) badRequests.push(`${r.url()} (${r.failure()?.errorText || 'failed'})`); });
    page.on('response', (r) => { if (r.url().startsWith(base) && r.status() >= 400 && isFatalRequest(r.url())) badRequests.push(`${r.url()} HTTP ${r.status()}`); });
    const t0 = Date.now();
    await page.goto(`${base}/demo.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => window.__candelaFrame >= 30, { timeout: 60000 });
    record.startupMs = Date.now() - t0;
    const candela = await page.evaluate(() => window.__candela);
    record.candela = candela;
    if (!(candela?.fps > 0)) fail(`demo fps=${candela?.fps} not >0`);
    if (candela?.drawCalls !== 4) fail(`demo drawCalls=${candela?.drawCalls} != 4`);
    if (candela?.triangles !== 3952) fail(`demo triangles=${candela?.triangles} != 3952`);
    if (candela?.ok !== true) fail(`demo ok=${candela?.ok} != true (error=${candela?.error ?? 'none'})`);
    await page.close();
    const m4 = await browser.newPage();
    m4.on('pageerror', (e) => fail(`m4 pageerror: ${e.message}`));
    m4.on('requestfailed', (r) => { if (r.url().startsWith(base) && isFatalRequest(r.url())) badRequests.push(`${r.url()} (${r.failure()?.errorText || 'failed'})`); });
    m4.on('response', (r) => { if (r.url().startsWith(base) && r.status() >= 400 && isFatalRequest(r.url())) badRequests.push(`${r.url()} HTTP ${r.status()}`); });
    await m4.goto(`${base}/m4-demo.html`, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await m4.waitForFunction(() => window.__candelaPython !== undefined, { timeout: 120000 });
    const r = await m4.evaluate(() => window.__candelaPython);
    record.python = r;
    record.pyodideWarmMs = typeof r?.warmLoadMs === 'number' ? r.warmLoadMs : null;
    if (r?.ok !== true) fail(`m4 ok=${r?.ok}`);
    if (!(typeof r?.warmLoadMs === 'number' && r.warmLoadMs > 0)) fail(`m4 warmLoadMs=${r?.warmLoadMs}`);
    if (!(typeof r?.warmLoadMs === 'number' && r.warmLoadMs < 2000)) fail(`m4 warmLoadMs=${r?.warmLoadMs} >= 2000ms budget`);
    if (!r?.physics) fail('m4 physics report missing');
    else {
      if (r.physics.body_count < 4) fail(`m4 physics body_count=${r.physics.body_count} < 4`);
      if (!(r.physics.collisions > 0)) fail(`m4 physics collisions=${r.physics.collisions}`);
      if (!(r.physics.forces > 0)) fail(`m4 physics forces=${r.physics.forces}`);
      if (!(r.physics.ticks >= 30)) fail(`m4 physics ticks=${r.physics.ticks} < 30`);
    }
    if (!r?.light) fail('m4 light report missing');
    else {
      if (!(r.light.ticks >= 10)) fail(`m4 light ticks=${r.light.ticks} < 10`);
      if (r.light.toggles < 1) fail(`m4 light toggles=${r.light.toggles}`);
      if (Math.abs((r.light.light?.intensity ?? -1) - 3.0) > 0.001) fail(`m4 light intensity=${r.light.light?.intensity} != 3.0`);
    }
    if (r?.reload?.ticks !== 5) fail(`m4 reload ticks=${r?.reload?.ticks} != 5`);
    if (r?.reloadSpawnHandlerCount !== 1) fail(`m4 reloadSpawnHandlerCount=${r?.reloadSpawnHandlerCount} != 1`);
    if (!Array.isArray(r?.errors) || r.errors.length !== 0) fail(`m4 error drain=${JSON.stringify(r?.errors)}`);
    const pixels = await m4.evaluate(() => {
      const c = document.querySelector('#scene');
      const gl = c.getContext('webgl2');
      if (!gl) return null;
      const px = new Uint8Array(c.width * c.height * 4);
      gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let nonBg = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i] > 20 || px[i + 1] > 20 || px[i + 2] > 20) nonBg++;
      return nonBg;
    });
    record.canvasNonBgPixels = pixels;
    if (!(typeof pixels === 'number' && pixels >= 100)) fail(`m4 canvas non-background pixels=${pixels} < 100`);
    await m4.close();
    if (badRequests.length) fail(`local request failures: ${badRequests.join(' | ')}`);
  } finally { await browser.close(); }
} catch (e) { fail(`headless proof failed: ${e.message}`); }
finally { server.close(); }
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify({ ok: record.ok, failures: record.failures, startupMs: record.startupMs,
  pyodideWarmMs: record.pyodideWarmMs, candela: record.candela, python: record.python }, null, 2));
process.exit(record.ok ? 0 : 1);
