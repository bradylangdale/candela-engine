#!/usr/bin/env node
// Cube face-color check: each of the 6 faces a different known color,
// viewed straight-on, pixel-verified in scene.
//   node scripts/cube-faces-check.mjs [--out evidence/cube-faces]
// Drives spikes/m0/cube-faces.html (webgl2 profile), which draws the
// ENGINE's cubeGeometry (apps/web/engine.js) unlit with backface
// culling on. For each face: setFace -> readPixels(full frame) ->
// assert center pixel == face color exactly AND face-color coverage
// is the full projected face -> screenshot. Self-serves the repo
// (same pattern as orbit-check.mjs) so CI needs no external server.
// Exits 0 iff all 6 faces pass; writes <out>/report.json.
//
// Why this check used to be useless (Brady, 2026-12-29: "there was
// supposed to be a test that checks each face of the unit cube"):
//   1. The page hand-rolled its own cube copy whose -Y corner order
//      was correct; the engine's cubeGeometry had diverged and lost
//      a bottom-face triangle to backface culling. The test never
//      exercised engine geometry.
//   2. The page never enabled CULL_FACE, so even a wrongly wound
//      triangle still rasterized.
//   3. The coverage bar was >10% of frame while a full face covers
//      ~18.8% — a half face (9.4% culled, 14.1% unculled union)
//      would have passed or nearly passed.
//   4. It was not wired into any CI workflow.
// All four are fixed: engine geometry, culling on, coverage bar at
// ~90% of the full-face fraction plus a cross-face symmetry check,
// and a step in the CI orbit job.
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const FACES = [
  { name: '+Z', color: [255, 0, 0] },
  { name: '-Z', color: [0, 255, 0] },
  { name: '+X', color: [0, 0, 255] },
  { name: '-X', color: [255, 255, 0] },
  { name: '+Y', color: [255, 0, 255] },
  { name: '-Y', color: [0, 255, 255] },
];
// Straight-on at DIST 2.5, fov PI/3, 480x480: a full face covers
// 0.1878 of the frame (measured, identical for all 6 faces). Require
// >= 0.17 (~90% of full) per face — one missing triangle leaves
// ~0.094 with culling on — and min/max coverage symmetry >= 0.95 so
// no face can quietly shrink relative to the others.
const MIN_FRACTION = 0.17;
const MIN_SYMMETRY = 0.95;
const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'evidence/cube-faces';
mkdirSync(out, { recursive: true });

const root = join(dirname(new URL(import.meta.url).pathname), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };
const server = createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  const path = normalize(join(root, rel));
  if (!existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/spikes/m0/cube-faces.html`;

const browser = await puppeteer.launch(launchOptions('webgl2'));
const report = { when: new Date().toISOString(), faces: {}, ok: true };
try {
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('PAGEERROR', e.message));
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => window.__candelaCubeFaces?.ready, { timeout: 20000 });
  for (const { name, color } of FACES) {
    await page.evaluate(n => window.__candelaCubeFacesSet(n), name);
    await page.waitForFunction(n => window.__candelaCubeFaces?.face === n, { timeout: 5000 }, name);
    const state = await page.evaluate(() => window.__candelaCubeFaces);
    const pixels = await page.evaluate(() => {
      const canvas = document.querySelector('#gl');
      const gl = canvas.getContext('webgl2');
      const px = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return { w: canvas.width, h: canvas.height, px: Array.from(px) };
    });
    const { w, h, px } = pixels;
    const center = (Math.floor(h / 2) * w + Math.floor(w / 2)) * 4;
    const centerPixel = [px[center], px[center + 1], px[center + 2], px[center + 3]];
    let faceCount = 0;
    for (let i = 0; i < px.length; i += 4)
      if (px[i] === color[0] && px[i + 1] === color[1] && px[i + 2] === color[2]) faceCount++;
    const fraction = faceCount / (w * h);
    const pass = state.glError === null
      && centerPixel[0] === color[0] && centerPixel[1] === color[1] && centerPixel[2] === color[2]
      && fraction >= MIN_FRACTION;
    report.faces[name] = { color, centerPixel, facePixels: faceCount,
      fraction: +fraction.toFixed(4), glError: state.glError, pass };
    report.ok &&= pass;
    console.log(`${name} ${pass ? 'PASS' : 'FAIL'} center=${centerPixel.join(',')} fraction=${fraction.toFixed(4)} (min ${MIN_FRACTION}) glError=${state.glError}`);
    const box = await page.evaluate(() => {
      const r = document.querySelector('#gl').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    await page.screenshot({ path: join(out, name.replace('+', 'plus').replace('-', 'minus') + '.png'), clip: box });
  }
  const fractions = FACES.map(({ name }) => report.faces[name].fraction);
  const symmetry = Math.min(...fractions) / Math.max(...fractions);
  report.symmetry = +symmetry.toFixed(4);
  const symmetryPass = symmetry >= MIN_SYMMETRY;
  report.ok &&= symmetryPass;
  console.log(`symmetry min/max=${symmetry.toFixed(4)} (min ${MIN_SYMMETRY}) ${symmetryPass ? 'PASS' : 'FAIL'}`);
} finally {
  await browser.close();
  server.close();
}
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(report.ok ? 'CUBE-FACES OK' : 'CUBE-FACES FAIL');
process.exit(report.ok ? 0 : 1);
