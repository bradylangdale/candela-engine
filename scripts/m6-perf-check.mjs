#!/usr/bin/env node
// M6 perf sign-off (#225): one run over the two acceptance demos —
// M1 PBR scene (apps/web/demo.html) and the M5 physics demo
// (apps/web/m5-demo.html) — served from a plain static server, the
// same shape as the published (GitHub Pages) hosting.
//   node scripts/m6-perf-check.mjs [--profile webgl2|webgpu-native]
//                                   [--device-label "…"] [--out FILE]
//                                   [--window-size WxH] [--accept-headless]
// Reuses scripts/harness.mjs launch profiles (no second driver).
// Budgets (SCOPE, #225): desktop >=60 fps @1080p, mobile >=30 fps
// @720p, <100 draw calls, Python load <2 s warm. The fps budgets are
// only CLAIMED on a real-device lane (webgpu-native with a non-fallback
// adapter); SwiftShader/headless fps is recorded as supporting evidence
// only and never substitutes for a device run. drawCalls and Python
// load are asserted on every lane. --device-label names the machine
// the run was taken on; leave it unset for headless CI.
//   CHROME_PATH=/path/to/chrome node scripts/m6-perf-check.mjs
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions, isSoftwareAdapter } from './harness.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const profile = opt('profile', 'webgl2');
const out = opt('out', 'm6-perf-check.json');
const deviceLabel = opt('device-label', null);
const acceptHeadless = args.includes('--accept-headless');
const windowSizeRaw = opt('window-size', '960,540');
const windowSizeMatch = /^(\d+)[x,](\d+)$/.exec(windowSizeRaw);
if (!windowSizeMatch) throw new Error(`bad --window-size "${windowSizeRaw}" (want WxH, e.g. 1920,1080)`);
const windowSize = `${windowSizeMatch[1]},${windowSizeMatch[2]}`;
const windowW = Number(windowSizeMatch[1]);
const windowH = Number(windowSizeMatch[2]);
const timeoutMs = 120000; // Pyodide CDN load is the long pole
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const record = { issue: 225, profile, deviceLabel, lanes: {}, budgets: {}, ok: false, failures: [] };
const fail = (msg) => record.failures.push(msg);
const realDevice = profile === 'webgpu-native';

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.py': 'text/plain', '.wasm': 'application/wasm', '.gltf': 'application/json', '.bin': 'application/octet-stream', '.css': 'text/css', '.png': 'image/png' };
const server = createServer((req, res) => {
  const reqPath = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  const path = normalize(join(root, reqPath));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// --- M1 PBR demo -------------------------------------------------------
async function m1Lane() {
  const browser = await puppeteer.launch(launchOptions(profile, undefined, windowSize));
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: windowW, height: windowH });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message || e)));
    await page.goto(`${base}/apps/web/demo.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => window.__candelaFrame >= 30, { timeout: timeoutMs }, 30);
    // Sustained fps: frames 30->150 elapsed in-page (rAF poll), not one
    // fast interval at frame 30. __candela.fps stays the instant sample.
    const sustained = await page.evaluate(() => new Promise((resolve) => {
      let start = null;
      const tick = () => {
        const frame = window.__candelaFrame ?? 0;
        if (start === null) {
          if (frame < 30) { requestAnimationFrame(tick); return; }
          start = { frame, t: performance.now() };
        }
        if (frame >= 150) {
          const elapsedMs = performance.now() - start.t;
          resolve({ startFrame: start.frame, endFrame: frame, elapsedMs,
            fps: Math.round((frame - start.frame) / (elapsedMs / 1000) * 100) / 100 });
        } else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })).catch((e) => ({ error: String(e.message || e) }));
    const candela = await page.evaluate(() => window.__candela);
    const resolution = await page.evaluate(() => {
      const canvas = document.querySelector('#gl');
      return { innerWidth: window.innerWidth, innerHeight: window.innerHeight,
        canvasWidth: canvas?.width ?? null, canvasHeight: canvas?.height ?? null,
        devicePixelRatio: window.devicePixelRatio ?? null };
    }).catch(() => null);
    const entry = { url: `${base}/apps/web/demo.html`, candela, sustained, resolution,
      headless: true, pageErrors: errors,
      evidenceClass: realDevice ? 'real-device' : 'headless/SwiftShader (supporting only)' };
    // Visible pixels, not just counters: count non-clear-colour pixels,
    // at the canvas's actual backing size (not a pinned 960x540).
    const pixelCheck = await page.evaluate(() => {
      const canvas = document.querySelector('#gl');
      const gl = canvas.getContext('webgl2');
      if (!gl) return { error: 'no webgl2 context' };
      const px = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let nonClear = 0;
      for (let i = 0; i < px.length; i += 4)
        if (px[i] !== 5 || px[i + 1] !== 10 || px[i + 2] !== 31) nonClear++;
      return { nonClearPixels: nonClear, canvasWidth: canvas.width, canvasHeight: canvas.height };
    }).catch((e) => ({ error: String(e.message || e) }));
    entry.pixelCheck = pixelCheck;
    if (realDevice) {
      const probe = await page.evaluate(() => window.__candelaWebGPUProbe()).catch((e) => ({ error: String(e.message || e) }));
      entry.webgpuProbe = probe;
      // Real-device claim requires an adapter that actually answered:
      // the WebGL2 main pass renders on the same profile, so fps alone
      // never proves a WebGPU adapter was present. Software adapters
      // are rejected on vendor/device/architecture strings too, not
      // only isFallbackAdapter (a SwiftShader/llvmpipe ICD can answer
      // as default with fallback flag false/null).
      entry.realDevice = Boolean(probe?.present && !isSoftwareAdapter(probe));
      if (!entry.realDevice) entry.evidenceClass = 'adapter absent/fallback on native profile (supporting only)';
    }
    record.lanes.m1 = entry;
    if (!candela || candela.ok !== true) fail(`m1: __candela.ok=${candela?.ok} error=${candela?.error ?? 'none'}`);
    if (!(candela?.drawCalls < 100)) fail(`m1: drawCalls=${candela?.drawCalls} not <100`);
    if (errors.length) fail(`m1: pageErrors: ${errors.join(' | ')}`);
    if (pixelCheck.error) fail(`m1: pixel readback ${pixelCheck.error}`);
    else if (!(pixelCheck.nonClearPixels >= 100)) fail(`m1: only ${pixelCheck.nonClearPixels} non-clear pixels — blank frame`);
    if (sustained.error) fail(`m1: sustained fps sample: ${sustained.error}`);
    // Claim gates: non-fallback adapter AND window >=1920x1080 AND a
    // named device AND sustained (not instant) fps. The demo CSS caps
    // the canvas at min(960px,100%), so canvas backing is recorded
    // separately — the 1080p gate is on the window, not the backing.
    const at1080p = (resolution?.innerWidth ?? 0) >= 1920 && (resolution?.innerHeight ?? 0) >= 1080;
    const gates = { adapter: Boolean(entry.realDevice), at1080p, deviceLabel: Boolean(deviceLabel),
      headlessAccepted: acceptHeadless, sustainedFps: sustained.fps ?? null };
    entry.claimGates = gates;
    const claimable = realDevice && entry.realDevice && at1080p && Boolean(deviceLabel) && acceptHeadless && typeof sustained.fps === 'number';
    if (claimable) {
      if (!(sustained.fps >= 60)) fail(`m1 real-device: sustained fps=${sustained.fps} < 60 @1080p`);
      record.budgets.desktopFps = { value: sustained.fps, threshold: 60, claimed: true, class: 'real-device',
        resolution, deviceLabel, headless: true, gates };
    } else {
      const missing = ['adapter', 'at1080p', 'deviceLabel', 'headlessAccepted']
        .filter((k) => gates[k] !== true).join(', ');
      record.budgets.desktopFps = { value: sustained.fps ?? candela?.fps ?? null, threshold: 60, claimed: false,
        class: entry.evidenceClass, resolution, deviceLabel, headless: true,
        note: `supporting only — claim gates not all met${missing ? ` (missing: ${missing})` : ''}; fps is sustained frames 30->150, not the instant sample` };
    }
    record.budgets.drawCallsM1 = { value: candela?.drawCalls ?? null, threshold: '<100', pass: (candela?.drawCalls ?? 999) < 100 };
  } finally { await browser.close(); }
}

// --- M5 physics demo (WebGL2 lane) -------------------------------------
async function m5Lane() {
  const browser = await puppeteer.launch(launchOptions('webgl2'));
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message || e)));
    await page.goto(`${base}/apps/web/m5-demo.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => window.__candelaM5 !== undefined, { timeout: timeoutMs });
    const report = await page.evaluate(() => window.__candelaM5);
    const entry = { url: `${base}/apps/web/m5-demo.html`, report, pageErrors: errors, evidenceClass: 'headless/SwiftShader (supporting only)' };
    const pixels = await page.evaluate(async () => {
      if (!window.__candelaSample) return null;
      const { px } = await window.__candelaSample();
      let nonBg = 0;
      for (let i = 0; i < px.length; i += 4)
        if (px[i] > 25 || px[i + 1] > 25 || px[i + 2] > 35) nonBg++;
      return nonBg;
    }).catch(() => null);
    entry.canvasNonBgPixels = pixels;
    record.lanes.m5 = entry;
    if (report?.ok !== true) fail(`m5: ok=${report?.ok} error=${report?.error}`);
    if (!(report?.drawCalls < 100)) fail(`m5: drawCalls=${report?.drawCalls} not <100`);
    if (errors.length) fail(`m5: pageErrors: ${errors.join(' | ')}`);
    if (!(typeof report?.loadMs === 'number')) fail(`m5: Python loadMs missing/non-numeric: ${JSON.stringify(report?.loadMs)}`);
    if (typeof report?.loadMs === 'number' && report.loadMs >= 2000) fail(`m5: Python load ${report.loadMs}ms >= 2000ms`);
    if (!(report?.physics?.settled === true && report?.physics?.fell === true && report?.physics?.rotated === true))
      fail(`m5: box did not tumble/settle: ${JSON.stringify(report?.physics)}`);
    if (!(typeof pixels === 'number' && pixels >= 500)) fail(`m5: canvas non-background pixels=${pixels} < 500`);
    record.budgets.drawCallsM5 = { value: report?.drawCalls ?? null, threshold: '<100', pass: (report?.drawCalls ?? 999) < 100 };
    record.budgets.pythonLoad = { valueMs: report?.loadMs ?? null, thresholdMs: 2000, pass: typeof report?.loadMs === 'number' && report.loadMs < 2000, note: 'loadMs as reported by the Pyodide worker (first init); warm re-ping returns the same cached value' };
    record.budgets.mobileFps = { value: null, threshold: 30, claimed: false, class: 'unmeasured — needs named weakest-target phone @720p' };
  } finally { await browser.close(); }
}

await m1Lane();
await m5Lane();
server.close();
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify({ ok: record.ok, failures: record.failures, budgets: record.budgets, m1: record.lanes.m1?.candela ?? null, m5: record.lanes.m5?.report ? { ok: record.lanes.m5.report.ok, drawCalls: record.lanes.m5.report.drawCalls, loadMs: record.lanes.m5.report.loadMs, physics: record.lanes.m5.report.physics } : null }));
process.exit(record.ok ? 0 : 1);
