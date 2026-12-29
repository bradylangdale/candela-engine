#!/usr/bin/env node
// M3 golden visual gate (#169): physics-demo.html debug-draw capture,
// desktop 960x540 + phone 390x844 DPR 2, WebGL2 + WebGPU. Loads with
// ?freeze=1&steps=90 for a deterministic pre-stepped scene, sets the
// orbit camera via __candelaSetCamera, screenshots the #gl element, and
// diffs against tests/visual/golden/physics-<api>-<lane>.png with
// pixelmatch (threshold 0.1, pass if diff ratio < 0.1%).
//   node scripts/m3-visual-check.mjs [--lane desktop|phone|all]
//     [--api webgl2|webgpu|all] [--golden-dir DIR] [--out-dir DIR]
//     [--out FILE] [--min-frames N] [--timeout-ms N]
//     [--threshold N] [--max-diff-ratio N] [--update-golden] [--no-stability]
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import { launchOptions } from './harness.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const has = (name) => args.includes(`--${name}`);
const laneArg = opt('lane', 'all');
const apiArg = opt('api', 'all');
const goldenDir = opt('golden-dir', 'tests/visual/golden');
const outDir = opt('out-dir', 'm3-visual-check');
const out = opt('out', 'm3-visual-check.json');
const minFrames = Number(opt('min-frames', '5'));
const timeoutMs = Number(opt('timeout-ms', '60000'));
const webgpuTimeoutMs = Number(opt('webgpu-timeout-ms', '120000'));
const threshold = Number(opt('threshold', '0.1'));
const maxDiffRatio = Number(opt('max-diff-ratio', '0.001'));
const updateGolden = has('update-golden');
const stability = !has('no-stability');
if (!['desktop', 'phone', 'all'].includes(laneArg)) { console.error(`--lane must be desktop|phone|all, got ${laneArg}`); process.exit(2); }
if (!['webgl2', 'webgpu', 'all'].includes(apiArg)) { console.error(`--api must be webgl2|webgpu|all, got ${apiArg}`); process.exit(2); }
mkdirSync(outDir, { recursive: true });
mkdirSync(goldenDir, { recursive: true });

let puppeteer, pixelmatch, PNG;
try {
  puppeteer = (await import('puppeteer-core')).default;
  pixelmatch = (await import('pixelmatch')).default;
  ({ PNG } = await import('pngjs'));
} catch (e) {
  console.error(`m3-visual-check: missing dependency (${e.message})\nRun: npm install --no-save --no-package-lock puppeteer-core pixelmatch pngjs`);
  process.exit(2);
}

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = createServer((req, res) => {
  let path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '')));
  if (existsSync(path) && statSync(path).isDirectory()) {
    if (!req.url.endsWith('/')) { res.writeHead(302, { Location: req.url + '/' }); res.end(); return; }
    path = join(path, 'index.js');
  } else if (!path.includes('.')) {
    if (existsSync(path + '.js')) path = path + '.js';
    else if (existsSync(path + '/index.js')) path = path + '/index.js';
  }
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

function diffPng(aBuf, bBuf) {
  const a = PNG.sync.read(Buffer.from(aBuf));
  const b = PNG.sync.read(Buffer.from(bBuf));
  if (a.width !== b.width || a.height !== b.height)
    return { ratio: 1, pixels: a.width * a.height, total: a.width * a.height, diffBuffer: null, sizeMismatch: `${a.width}x${a.height} vs ${b.width}x${b.height}` };
  const diff = new PNG({ width: a.width, height: a.height });
  const n = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold, includeAA: false });
  const total = a.width * a.height;
  return { ratio: n / total, pixels: n, total, diffBuffer: PNG.sync.write(diff) };
}

const LANES = {
  desktop: { viewport: { width: 960, height: 540 } },
  phone: { viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
};

async function capture(browser, api, lane) {
  const page = await browser.newPage();
  await page.setViewport(LANES[lane].viewport);
  const timeout = api === 'webgpu' ? webgpuTimeoutMs : timeoutMs;
  const entry = { name: `physics-${api}-${lane}`, api, lane, viewport: LANES[lane].viewport, ok: false, failures: [], candela: null };
  try {
    const q = [`freeze=1`, `steps=90`];
    if (api === 'webgpu') q.push('api=webgpu', 'sample=1');
    if (lane === 'phone') q.push('canvas=390x844');
    await page.goto(`${base}/apps/web/physics-demo.html?${q.join('&')}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction(() => typeof window.__candelaSetCamera === 'function', { timeout });
    await page.evaluate(() => window.__candelaSetCamera(Math.PI / 4, 1.2, 6));
    await page.waitForFunction((n) => (window.__candela?.frame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (!(L.drawCalls < 100)) entry.failures.push(`drawCalls=${L.drawCalls} >= 100`);
    if (!(L.segments > 0)) entry.failures.push(`segments=${L.segments}`);
    if (!(L.stepCount > 0)) entry.failures.push(`stepCount=${L.stepCount}`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.initError) entry.failures.push(`initError=${L.initError}`);
    if (L.bodyCount < 6) entry.failures.push(`bodyCount=${L.bodyCount} < 6`);
    if (L.jointCount < 1) entry.failures.push(`jointCount=${L.jointCount} < 1`);
    await new Promise((r) => setTimeout(r, 500));
    if (api === 'webgpu') {
      // Element screenshots of a headless WebGPU canvas come back
      // solid white (swapchain never flips without a present), so
      // capture the frameTex readback instead — same pattern as
      // m2-visual-check. Reject a blank capture outright: a white
      // PNG would diff 1.0 against a real golden, but a white
      // golden would pass trivially against itself.
      const rb = await page.evaluate(() => window.__candelaSample());
      const rbPng = new PNG({ width: rb.w, height: rb.h });
      rbPng.data = Buffer.from(rb.px);
      entry.png = PNG.sync.write(rbPng);
      let nonClear = 0; const seen = new Set();
      for (let i = 0; i < rb.px.length; i += 4) {
        seen.add(`${rb.px[i]},${rb.px[i + 1]},${rb.px[i + 2]}`);
        if (!(rb.px[i] === 13 && rb.px[i + 1] === 13 && rb.px[i + 2] === 20)) nonClear++;
      }
      entry.sample = { w: rb.w, h: rb.h, nonClearPixels: nonClear, uniqueColors: seen.size };
      if (seen.size <= 1) entry.failures.push(`WebGPU readback has ${seen.size} unique color(s) — blank capture`);
      if (nonClear < 100) entry.failures.push(`WebGPU readback non-clear pixels=${nonClear} < 100 (debug lines not rendered?)`);
    } else {
      const el = await page.$('#gl');
      entry.png = await el.screenshot();
    }
  } catch (e) {
    entry.failures.push(`exception: ${e.message}`);
  }
  await page.close();
  return entry;
}

const results = [];
const apis = apiArg === 'all' ? ['webgl2', 'webgpu'] : [apiArg];
const lanes = laneArg === 'all' ? ['desktop', 'phone'] : [laneArg];
for (const api of apis) {
  const profile = api === 'webgpu' ? 'webgpu-vulkan' : 'webgl2';
  const browser = await puppeteer.launch(launchOptions(profile, process.env.CHROME_PATH));
  try {
    for (const lane of lanes) {
      const goldenPath = join(goldenDir, `physics-${api}-${lane}.png`);
      const actualPath = join(outDir, `physics-${api}-${lane}-actual.png`);
      const entry = { name: `physics-${api}-${lane}`, api, lane, viewport: LANES[lane].viewport, ok: false, failures: [], candela: null, diffRatio: null, diffPixels: null, totalPixels: null, stabilityRatio: null, actual: actualPath, golden: goldenPath, expected: null, diff: null, updateGolden: updateGolden || null };
      const first = await capture(browser, api, lane);
      entry.candela = first.candela;
      entry.failures.push(...first.failures);
      if (!first.png) { entry.failures.push('no capture produced'); results.push(entry); continue; }
      writeFileSync(actualPath, first.png);
      if (updateGolden) {
        if (stability) {
          const second = await capture(browser, api, lane);
          entry.failures.push(...second.failures.map((f) => `stability-run: ${f}`));
          if (second.png) {
            const s = diffPng(first.png, second.png);
            entry.stabilityRatio = +s.ratio.toFixed(6);
            if (s.sizeMismatch) entry.failures.push(`stability size mismatch: ${s.sizeMismatch}`);
            else if (s.ratio >= maxDiffRatio) entry.failures.push(`stability diff ratio=${s.ratio.toFixed(6)} >= ${maxDiffRatio} (two back-to-back captures differ)`);
          } else entry.failures.push('stability re-capture produced no PNG');
        }
        if (entry.failures.length === 0) { writeFileSync(goldenPath, first.png); entry.goldenWritten = true; }
      } else {
        if (!existsSync(goldenPath)) entry.failures.push(`no golden at ${goldenPath} — seed with --update-golden (reviewed step)`);
        else {
          const d = diffPng(first.png, readFileSync(goldenPath));
          entry.diffRatio = +d.ratio.toFixed(6); entry.diffPixels = d.pixels; entry.totalPixels = d.total;
          if (d.sizeMismatch) entry.failures.push(`size mismatch: ${d.sizeMismatch}`);
          else if (d.ratio >= maxDiffRatio) {
            entry.failures.push(`diff ratio=${d.ratio.toFixed(6)} (${d.pixels}/${d.total} pixels) >= ${maxDiffRatio}`);
            const expPath = join(outDir, `physics-${api}-${lane}-expected.png`);
            const diffPath = join(outDir, `physics-${api}-${lane}-diff.png`);
            copyFileSync(goldenPath, expPath); entry.expected = expPath;
            if (d.diffBuffer) { writeFileSync(diffPath, d.diffBuffer); entry.diff = diffPath; }
          }
        }
      }
      entry.ok = entry.failures.length === 0;
      results.push(entry);
    }
  } finally { await browser.close(); }
}
server.close();
const ok = results.every((r) => r.ok);
const report = { when: new Date().toISOString(), ok, results };
writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 1);
