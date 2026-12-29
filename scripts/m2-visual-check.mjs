#!/usr/bin/env node
// M2 golden visual gate (#157, Brady on PR #156): golden screenshot diff
// for apps/web/m2-demo.html, mirroring the M1 gate in
// scripts/visual-check.mjs (#89) — desktop 960x540 and phone-emulated
// 390x844 DPR 2, both as the #gl canvas element (not the full page:
// a page capture includes HUD text/buttons whose font metrics differ
// Windows vs Ubuntu CI — the gate must prove GL pixels, not typography),
// on both APIs: WebGL2 (Tier 0) and WebGPU (Tier 1 + SSAO).
// Asserts the __candela contract (frame>=30, drawCalls 8 WebGL2 / 9 WebGPU, triangles
// 98 WebGL2 / 99 WebGPU, glError null, ibl/probe/csm/bake flags,
// ssao only on WebGPU) and the decoded bake manifest (version 1,
// 4 probes, 6 cascades, checksum ok, up > down), then diffs each
// capture against a committed golden in tests/visual/golden/ with
// pixelmatch (threshold 0.1, includeAA: false, pass if diff ratio
// < 0.1% of pixels). m2-demo.html's canvas is a fixed 480x480 surface by default; the
// phone leg loads ?canvas=390x844, so the phone capture is a real
// phone-shaped render on both APIs, not a viewport-only duplicate.
//   node scripts/m2-visual-check.mjs [--lane desktop|phone|all]
//                                    [--api webgl2|webgpu|all]
//                                    [--golden-dir DIR] [--out-dir DIR]
//                                    [--out FILE] [--min-frames N]
//                                    [--timeout-ms N] [--threshold N]
//                                    [--max-diff-ratio N]
//                                    [--update-golden] [--no-stability]
//   --update-golden: capture twice per combo, require a back-to-back
//     stability diff < max-diff-ratio, then write the first capture as
//     the golden. Normal runs NEVER write goldens — a failing run can
//     never auto-overwrite a baseline.
//   On a diff failure, writes {api}-{lane}-actual.png,
//   {api}-{lane}-expected.png (copy of the golden) and
//   {api}-{lane}-diff.png (red-highlight) to out-dir.
//   Actual captures always land in out-dir (default: m2-visual-check,
//   git-ignored scratch — screenshots live in the PR, not the repo).
// Needs: npm install --no-save --no-package-lock puppeteer-core pixelmatch pngjs
// Chrome via CHROME_PATH or the harness profile resolution.
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import { launchOptions } from './harness.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const has = (name) => args.includes(`--${name}`);
const laneArg = opt('lane', 'all');
const apiArg = opt('api', 'all');
const goldenDir = opt('golden-dir', 'tests/visual/golden');
const outDir = opt('out-dir', 'm2-visual-check');
const out = opt('out', 'm2-visual-check.json');
const minFrames = Number(opt('min-frames', '30'));
const timeoutMs = Number(opt('timeout-ms', '60000'));
const webgpuTimeoutMs = Number(opt('webgpu-timeout-ms', '120000'));
const threshold = Number(opt('threshold', '0.1'));
const maxDiffRatio = Number(opt('max-diff-ratio', '0.001'));
const updateGolden = has('update-golden');
const stability = !has('no-stability');
if (!['desktop', 'phone', 'all'].includes(laneArg)) {
  console.error(`--lane must be desktop|phone|all, got ${laneArg}`);
  process.exit(2);
}
if (!['webgl2', 'webgpu', 'all'].includes(apiArg)) {
  console.error(`--api must be webgl2|webgpu|all, got ${apiArg}`);
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
mkdirSync(goldenDir, { recursive: true });

let puppeteer, pixelmatch, PNG;
try {
  puppeteer = (await import('puppeteer-core')).default;
  pixelmatch = (await import('pixelmatch')).default;
  ({ PNG } = await import('pngjs'));
} catch (e) {
  console.error(`m2-visual-check: missing dependency (${e.message})\n` +
    'Run: npm install --no-save --no-package-lock puppeteer-core pixelmatch pngjs');
  process.exit(2);
}

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.css': 'text/css', '.svg': 'image/svg+xml' };
const server = createServer((req, res) => {
  const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '')));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// Compare two PNG buffers; returns {ratio, pixels, total, diffBuffer}.
function diffPng(aBuf, bBuf) {
  // puppeteer-core >=26 returns a Uint8Array from element.screenshot();
  // pngjs SyncReader slices it and then calls readUInt32BE, which only
  // Buffer has — normalize both inputs to Buffer first.
  const a = PNG.sync.read(Buffer.from(aBuf));
  const b = PNG.sync.read(Buffer.from(bBuf));
  if (a.width !== b.width || a.height !== b.height) {
    return { ratio: 1, pixels: a.width * a.height, total: a.width * a.height,
             diffBuffer: null, sizeMismatch: `${a.width}x${a.height} vs ${b.width}x${b.height}` };
  }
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
  const entry = { name: `m2-${api}-${lane}`, api, lane, viewport: LANES[lane].viewport,
                  ok: false, failures: [], candela: null, bake: null, sample: null };
  try {
    await page.goto(`${base}/apps/web/m2-demo.html${api === 'webgpu' ? '?api=webgpu&sample=1' : ''}${lane === 'phone' ? `${api === 'webgpu' ? '&' : '?'}canvas=390x844` : ''}`,
                    { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError),
                               { timeout }, minFrames);
    const frameBefore = await page.evaluate(() => window.__candelaFrame ?? 0);
    entry.candela = await page.evaluate(() => window.__candela);
    entry.bake = await page.evaluate(() => window.__candelaBake ?? null);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    const expectDraws = api === 'webgpu' ? 9 : 8; // +1 AO pass on WebGPU (engine counts 2 scene + 6 cascade + 1 AO)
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
    // Non-background pixel proof from the demo's own readback.
    const sample = await page.evaluate(() => window.__candelaSample());
    entry.sample = { w: sample.w, h: sample.h, pixels: Math.floor(sample.px.length / 4) };
    let bright = 0;
    for (let i = 0; i < sample.px.length; i += 4)
      if (sample.px[i] > 40 || sample.px[i + 1] > 40 || sample.px[i + 2] > 40) bright++;
    entry.sample.brightPixels = bright;
    if (bright < 100) entry.failures.push(`bright pixels=${bright} < 100 (scene not rendering?)`);
    // Capture: WebGPU renders offscreen (frameTex) in the rAF loop
    // and the headless surface does not reliably flip after
    // presentTexture (element screenshots come back white/black).
    // WebGL2 desktop screenshots the #gl element, but the phone
    // canvas (390x844) is taller than the emulated viewport once
    // the HUD is above it, so element screenshots frame-shift
    // between Windows and Ubuntu CI. Both phone lanes and WebGPU
    // therefore capture via the __candelaSample readback — the pure
    // drawing buffer at ?canvas=390x844, distinct from desktop.
    // WebGL2 readPixels is bottom-up, so flip rows for that lane.
    if (api === 'webgpu' || lane === 'phone') {
      const rb = await page.evaluate(() => window.__candelaSample());
      let px = Buffer.from(rb.px);
      if (api === 'webgl2') {
        const flipped = Buffer.alloc(px.length);
        const rowBytes = rb.w * 4;
        for (let y = 0; y < rb.h; y++)
          px.copy(flipped, y * rowBytes, (rb.h - 1 - y) * rowBytes, (rb.h - y) * rowBytes);
        px = flipped;
      }
      const rbPng = new PNG({ width: rb.w, height: rb.h });
      rbPng.data = px;
      entry.png = PNG.sync.write(rbPng);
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
      const goldenPath = join(goldenDir, `m2-${api}-${lane}.png`);
      const actualPath = join(outDir, `m2-${api}-${lane}-actual.png`);
      const entry = { name: `m2-${api}-${lane}`, api, lane, viewport: LANES[lane].viewport,
                      ok: false, failures: [], candela: null, bake: null, sample: null,
                      diffRatio: null, diffPixels: null, totalPixels: null,
                      stabilityRatio: null, actual: actualPath, golden: goldenPath,
                      expected: null, diff: null, updateGolden: updateGolden || null };
      const first = await capture(browser, api, lane);
      entry.candela = first.candela;
      entry.bake = first.bake;
      entry.sample = first.sample;
      entry.failures.push(...first.failures);
      if (!first.png) {
        entry.failures.push('no capture produced');
        results.push(entry);
        continue;
      }
      writeFileSync(actualPath, first.png);
      if (updateGolden) {
        if (stability) {
          const second = await capture(browser, api, lane);
          entry.failures.push(...second.failures.map((f) => `stability-run: ${f}`));
          if (second.png) {
            const s = diffPng(first.png, second.png);
            entry.stabilityRatio = +s.ratio.toFixed(6);
            if (s.sizeMismatch) entry.failures.push(`stability size mismatch: ${s.sizeMismatch}`);
            else if (s.ratio >= maxDiffRatio)
              entry.failures.push(`stability diff ratio=${s.ratio.toFixed(6)} >= ${maxDiffRatio} (two back-to-back captures differ)`);
          } else {
            entry.failures.push('stability re-capture produced no PNG');
          }
        }
        if (entry.failures.length === 0) {
          writeFileSync(goldenPath, first.png);
          entry.goldenWritten = true;
        }
      } else {
        if (!existsSync(goldenPath)) {
          entry.failures.push(`no golden at ${goldenPath} — seed with --update-golden (reviewed step)`);
        } else {
          const d = diffPng(first.png, readFileSync(goldenPath));
          entry.diffRatio = +d.ratio.toFixed(6);
          entry.diffPixels = d.pixels;
          entry.totalPixels = d.total;
          if (d.sizeMismatch) entry.failures.push(`size mismatch: ${d.sizeMismatch}`);
          else if (d.ratio >= maxDiffRatio) {
            entry.failures.push(`diff ratio=${d.ratio.toFixed(6)} (${d.pixels}/${d.total} pixels) >= ${maxDiffRatio}`);
            const expPath = join(outDir, `m2-${api}-${lane}-expected.png`);
            const diffPath = join(outDir, `m2-${api}-${lane}-diff.png`);
            copyFileSync(goldenPath, expPath);
            entry.expected = expPath;
            if (d.diffBuffer) { writeFileSync(diffPath, d.diffBuffer); entry.diff = diffPath; }
          }
        }
      }
      entry.ok = entry.failures.length === 0;
      results.push(entry);
    }
  } finally {
    await browser.close();
  }
}
server.close();
const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-demo.html`, updateGolden, threshold,
                 maxDiffRatio, results,
                 ok: results.length > 0 && results.every((r) => r.ok) };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
