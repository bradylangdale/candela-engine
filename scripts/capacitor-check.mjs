#!/usr/bin/env node
// #196 (M5-3) Capacitor proof: one apps/web build in the Android
// WebView, no second renderer, no demo fork.
//   1. capacitor.config.ts pins appId com.lumen.engine, webDir 'www'
//      (the staged tree), androidScheme https; apps/mobile/package.json
//      carries @capacitor/{core,android,cli} 9.x.
//   2. Stage the exact www tree (scripts/stage-capacitor-dist.mjs) and
//      assert demo.html + m4-demo.html + sibling assets
//      (suzanne.gltf/Suzanne.bin, physics-sandbox.py,
//      light-playground.py) are in it; no demo copy under apps/mobile
//      outside www/.
//   3. Serve ONLY www and drive it at the phone lane — 390x844,
//      DPR 2, touch — the same viewport the issue names. demo must
//      paint with the __candela contract (frame>=30, fps>0,
//      drawCalls===4, triangles===3952, ok===true), the canvas buffer
//      must be the CSS box * DPR (capped 2), and synthetic Pointer
//      Events (single drag orbit + two-pointer pinch) must change the
//      rendered pixels. m4 must report __candelaPython ok with warm
//      Pyodide <2s, per-tick overhead <1ms, physics ticks>=30,
//      light ticks>=10, reload ticks 5, handler count 1.
//   node scripts/capacitor-check.mjs [--out capacitor-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';
import { stageCapacitorDist } from './stage-capacitor-dist.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'capacitor-check.json';
const timeoutMs = 120000; // Pyodide CDN load is the long pole
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const www = stageCapacitorDist(root);
const record = { ok: false, failures: [], config: null, candela: null, python: null,
  touch: null, canvas: null, www };
const fail = (msg) => record.failures.push(msg);

// 1. Config + package pins
const cfgText = readFileSync(join(root, 'apps', 'mobile', 'capacitor.config.ts'), 'utf8');
record.config = { appId: /appId:\s*['"]([^'"]+)['"]/.exec(cfgText)?.[1] ?? null,
  webDir: /webDir:\s*['"]([^'"]+)['"]/.exec(cfgText)?.[1] ?? null,
  androidScheme: /androidScheme:\s*['"]([^'"]+)['"]/.exec(cfgText)?.[1] ?? null };
if (record.config.appId !== 'com.lumen.engine') fail(`appId=${record.config.appId}`);
if (record.config.webDir !== 'www') fail(`webDir=${record.config.webDir}`);
if (record.config.androidScheme !== 'https') fail(`androidScheme=${record.config.androidScheme}`);
const pkg = JSON.parse(readFileSync(join(root, 'apps', 'mobile', 'package.json'), 'utf8'));
for (const dep of ['@capacitor/core', '@capacitor/android'])
  if (!pkg.dependencies?.[dep]) fail(`package.json missing dependency ${dep}`);
if (!pkg.devDependencies?.['@capacitor/cli']) fail('package.json missing @capacitor/cli');
if (!existsSync(join(root, 'apps', 'mobile', 'android', 'app', 'src', 'main', 'AndroidManifest.xml')))
  fail('android project not generated (run: cd apps/mobile && npx cap add android)');
else {
  const manifest = readFileSync(join(root, 'apps', 'mobile', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
  if (!manifest.includes('package="com.lumen.engine"') && !manifest.includes('xmlns:android'))
    fail('AndroidManifest missing package/xmlns');
}

// 2. Exact www tree + no duplicated demo code outside www/
for (const f of ['index.html', 'demo.html', 'm4-demo.html', 'suzanne.gltf', 'Suzanne.bin',
  'physics-sandbox.py', 'light-playground.py'])
  if (!existsSync(join(www, f))) fail(`staged www missing ${f}`);
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? (['node_modules', 'www', 'build', 'assets'].includes(e.name) ? [] : walk(join(d, e.name)))
    : [join(d, e.name)]);
for (const f of walk(join(root, 'apps', 'mobile'))) {
  if (/(^|\/)demo\.html$/.test(f) || /(^|\/)shared\.js$/.test(f) || /(^|\/)m4-demo\.html$/.test(f))
    fail(`duplicated demo file in shell: ${f}`);
}

// 3. Exact-tree phone proof. Serve only www; every request outside
// it is a 404 by construction.
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.css': 'text/css', '.gltf': 'application/json',
  '.bin': 'application/octet-stream', '.py': 'text/plain', '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  const path = normalize(join(www, p));
  if (!path.startsWith(www) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

const pixelHash = () => {
  const c = document.querySelector('#gl');
  const gl = c.getContext('webgl2');
  if (!gl) return null;
  const px = new Uint8Array(c.width * c.height * 4);
  gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let sum = 0, xor = 0, nonBg = 0;
  for (let i = 0; i < px.length; i += 997) { sum = (sum + px[i]) >>> 0; xor ^= px[i]; }
  for (let i = 0; i < px.length; i += 4) if (px[i] > 20 || px[i + 1] > 20 || px[i + 2] > 20) nonBg++;
  return { hash: `${sum}:${xor}`, nonBg };
};

const browser = await puppeteer.launch(launchOptions('webgl2'));
try {
  // --- demo at phone viewport ---
  const page = await browser.newPage();
  await page.setViewport(PHONE);
  await page.goto(`${base}/demo.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForFunction((n) => window.__candelaFrame >= n, { timeout: timeoutMs }, 30);
  const candela = await page.evaluate(() => window.__candela);
  record.candela = candela;
  if (!(candela?.frame >= 30)) fail(`demo frame=${candela?.frame} < 30`);
  if (!(candela?.fps > 0)) fail(`demo fps=${candela?.fps} not >0`);
  if (candela?.drawCalls !== 4) fail(`demo drawCalls=${candela?.drawCalls} != 4`);
  if (candela?.triangles !== 3952) fail(`demo triangles=${candela?.triangles} != 3952`);
  if (candela?.ok !== true) fail(`demo ok=${candela?.ok} (error=${candela?.error ?? 'none'})`);
  if (candela?.shadow !== true) fail(`demo shadow=${candela?.shadow} != true`);
  record.canvas = await page.evaluate(() => {
    const c = document.querySelector('#gl');
    return { width: c.width, height: c.height, clientWidth: c.clientWidth,
      clientHeight: c.clientHeight, dpr: window.devicePixelRatio || 1 };
  });
  const dprCap = Math.min(record.canvas.dpr, 2);
  if (record.canvas.width !== Math.max(1, Math.floor((record.canvas.clientWidth || 960) * dprCap)))
    fail(`canvas buffer ${record.canvas.width}x${record.canvas.height} != CSS ${record.canvas.clientWidth}x${record.canvas.clientHeight} * DPR ${dprCap}`);
  if (record.canvas.height !== Math.max(1, Math.floor((record.canvas.clientHeight || 540) * dprCap)))
    fail(`canvas buffer height ${record.canvas.height} != CSS height ${record.canvas.clientHeight} * DPR ${dprCap}`);
  if (record.canvas.width === 960 && record.canvas.height === 540)
    fail('phone lane read fixed 960x540 buffer, not the phone viewport');
  const before = await page.evaluate(pixelHash);
  if (!(before?.nonBg >= 1000)) fail(`demo non-background pixels=${before?.nonBg} < 1000`);
  // Touch: single-pointer drag orbits, then two-pointer pinch dollies.
  await page.evaluate(() => {
    const c = document.querySelector('#gl');
    const fire = (type, id, x, y) => c.dispatchEvent(new PointerEvent(type, {
      pointerId: id, clientX: x, clientY: y, bubbles: true, isPrimary: id === 1 }));
    fire('pointerdown', 1, 200, 400);
    for (let i = 1; i <= 5; i++) fire('pointermove', 1, 200 + i * 12, 400);
    fire('pointerup', 1, 260, 400);
    fire('pointerdown', 2, 150, 400); fire('pointerdown', 3, 250, 400);
    for (let i = 1; i <= 4; i++) { fire('pointermove', 2, 150 - i * 8, 400); fire('pointermove', 3, 250 + i * 8, 400); }
    fire('pointerup', 2, 118, 400); fire('pointerup', 3, 282, 400);
  });
  await new Promise((r) => setTimeout(r, 400));
  const after = await page.evaluate(pixelHash);
  record.touch = { beforeHash: before?.hash, afterHash: after?.hash };
  if (!before || !after) fail('touch pixel hash unreadable');
  else if (before.hash === after.hash) fail('touch drag/pinch did not change rendered pixels');
  await page.screenshot({ path: 'capacitor-phone.png' });
  await page.close();

  // --- m4 at phone viewport ---
  const m4 = await browser.newPage();
  await m4.setViewport(PHONE);
  await m4.goto(`${base}/m4-demo.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await m4.waitForFunction(() => window.__candelaPython !== undefined, { timeout: timeoutMs });
  record.python = await m4.evaluate(() => window.__candelaPython);
  const r = record.python ?? {};
  if (r.ok !== true) fail(`m4 ok=${r.ok}`);
  if (!(typeof r.warmLoadMs === 'number' && r.warmLoadMs > 0)) fail(`m4 warmLoadMs=${r.warmLoadMs}`);
  if (!(r.warmLoadMs < 2000)) fail(`m4 warmLoadMs=${r.warmLoadMs} >= 2000ms budget`);
  if (!(typeof r.tickOverheadMs === 'number' && r.tickOverheadMs >= 0)) fail(`m4 tickOverheadMs=${r.tickOverheadMs}`);
  if (!(r.tickOverheadMs < 1)) fail(`m4 tickOverheadMs=${r.tickOverheadMs} >= 1ms budget`);
  if (!r.physics) fail('m4 physics report missing');
  else {
    if (r.physics.body_count < 4) fail(`m4 physics body_count=${r.physics.body_count} < 4`);
    if (!(r.physics.collisions > 0)) fail(`m4 physics collisions=${r.physics.collisions}`);
    if (!(r.physics.forces > 0)) fail(`m4 physics forces=${r.physics.forces}`);
    if (!(r.physics.ticks >= 30)) fail(`m4 physics ticks=${r.physics.ticks} < 30`);
  }
  if (!r.light) fail('m4 light report missing');
  else {
    if (!(r.light.ticks >= 10)) fail(`m4 light ticks=${r.light.ticks} < 10`);
    if (r.light.toggles < 1) fail(`m4 light toggles=${r.light.toggles}`);
    if (Math.abs((r.light.light?.intensity ?? -1) - 3.0) > 0.001) fail(`m4 light intensity=${r.light.light?.intensity} != 3.0`);
  }
  if (!r.reload) fail('m4 reload report missing');
  else if (r.reload.ticks !== 5) fail(`m4 reload ticks=${r.reload.ticks} != 5`);
  if (r.reloadSpawnHandlerCount !== 1) fail(`m4 reloadSpawnHandlerCount=${r.reloadSpawnHandlerCount} != 1`);
  if (!Array.isArray(r.errors) || r.errors.length !== 0) fail(`m4 error drain=${JSON.stringify(r.errors)}`);
  const m4Pixels = await m4.evaluate(() => {
    const c = document.querySelector('#scene');
    const gl = c.getContext('webgl2');
    if (!gl) return null;
    const px = new Uint8Array(c.width * c.height * 4);
    gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let nonBg = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i] > 20 || px[i + 1] > 20 || px[i + 2] > 20) nonBg++;
    return nonBg;
  });
  record.m4NonBgPixels = m4Pixels;
  if (!(typeof m4Pixels === 'number' && m4Pixels >= 100)) fail(`m4 canvas non-background pixels=${m4Pixels} < 100`);
  await m4.close();
} finally {
  await browser.close();
  server.close();
}
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify({ ok: record.ok, failures: record.failures }));
process.exit(record.ok ? 0 : 1);
