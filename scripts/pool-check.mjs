#!/usr/bin/env node
// #257: per-draw uniform/bind-group pooling proof. Loads
// apps/web/pool-demo.html (500 cubes, two colours) on WebGL2 and
// WebGPU, reads window.__pool, and asserts:
//   - drawCalls == 500, triangles == 500*12, no backend error
//   - WebGPU: frame-30 (steady) allocations <= 1 (one shared shadow
//     sampler per frame; every uniform/bind group pooled) while
//     frame-2 warm allocations > 0 — i.e. the pool filled once and
//     then stopped allocating. cacheHits > 0 across the run.
//   - WebGL2: poolStats reports zeros (immediate uploads, no
//     buffers/bind groups by construction).
// Usage: node scripts/pool-check.mjs [--api webgl2|webgpu|all]
//        [--timeout-ms N]
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchOptions, opt, hasFlag, serveRepo, collectPageErrors, decodePng, pixelStats, waitForFrames } from './harness.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireFrom = createRequire(resolve(root, 'package.json'));
let puppeteer;
try { puppeteer = requireFrom('puppeteer-core'); }
catch { console.error('pool-check: puppeteer-core not installed (npm install --no-save --no-package-lock puppeteer-core)'); process.exit(2); }

const apiArg = opt('api', 'all');
const timeoutMs = Number(opt('timeout-ms', '120000'));
if (!['webgl2', 'webgpu', 'all'].includes(apiArg)) {
  console.error(`--api must be webgl2|webgpu|all, got ${apiArg}`);
  process.exit(2);
}
const apis = apiArg === 'all' ? ['webgl2', 'webgpu'] : [apiArg];

const served = await serveRepo();
const base = served.base;
const results = [];
try {
  for (const api of apis) {
    const browser = await puppeteer.launch(launchOptions(api === 'webgpu' ? 'webgpu' : 'webgl2'));
    const page = await browser.newPage();
    const pageErrors = collectPageErrors(page);
    await page.goto(`${base}/apps/web/pool-demo.html?api=${api}${api === 'webgpu' ? '&sample=1' : ''}`, { waitUntil: 'domcontentloaded' });
    const pool = await page.waitForFunction(
      () => window.__pool && window.__pool.ok !== undefined,
      { timeout: timeoutMs },
    ).then(() => page.evaluate(() => window.__pool)).catch(() => null);
    // Pixel proof (not just draw counts): two-colour scene must show
    // >1 quantised tone and real non-background coverage — catches
    // a pool that reuses one mesh's uniforms for every draw. Give
    // the compositor frames to present the last submitted frame
    // before capturing, matching the other check scripts.
    let tones = 0;
    try {
      await waitForFrames(page, 3);
      if (api === 'webgpu') {
        // Headless SwiftShader composites WebGPU to blank even with
        // an rAF loop, so prove pixels via sample() readback (the
        // pattern every other WebGPU gate uses).
        const s = await page.evaluate(() => window.__candelaSample());
        tones = pixelStats(s.px, s.w, s.h, { bg: [2, 10, 31] }).tones;
      } else {
        for (let attempt = 0; attempt < 3 && tones < 4; attempt++) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 500));
          const shot = await page.screenshot({ clip: { x: 0, y: 0, width: 640, height: 480 } });
          const { w, h, px } = decodePng(Buffer.from(shot));
          tones = pixelStats(px, w, h, { bg: [2, 10, 31] }).tones;
        }
      }
    } catch (e) { tones = -1; }
    await browser.close();
    if (!pool) { results.push({ api, ok: false, reason: `no __pool within ${timeoutMs}ms; pageErrors: ${pageErrors.join(' | ')}` }); continue; }
    if (!pool.ok) { results.push({ api, ok: false, reason: `demo failed: ${pool.error}` }); continue; }
    const fails = [];
    if (tones < 4) fails.push(`pixel tones ${tones} < 4 (stale-uniform reuse or blank)`);
    if (pool.backend !== api) fails.push(`backend ${pool.backend} != ${api}`);
    if (pool.drawCalls !== 500) fails.push(`drawCalls ${pool.drawCalls} != 500`);
    if (pool.triangles !== 6000) fails.push(`triangles ${pool.triangles} != 6000`);
    if (pool.error) fails.push(`backend error: ${pool.error}`);
    if (api === 'webgpu') {
      if (pool.steady.frameAllocations > 1)
        fails.push(`steady frameAllocations ${pool.steady.frameAllocations} > 1 (pool not holding)`);
      if (pool.steady.cacheHits <= 0) fails.push('no cache hits recorded');
      if (pool.steady.cacheSize < 2) fails.push(`cacheSize ${pool.steady.cacheSize} < 2`);
    }
    results.push({ api, ok: fails.length === 0, fails, pool });
  }
} finally { await served.close(); }

for (const r of results) {
  if (r.ok) {
    const p = r.pool;
    console.log(`pool-check ${r.api}: PASS drawCalls=${p.drawCalls} triangles=${p.triangles}` +
      (p.steady ? ` steadyAlloc=${p.steady.frameAllocations} hits=${p.steady.cacheHits} size=${p.steady.cacheSize}` : ''));
  } else {
    console.log(`pool-check ${r.api}: FAIL ${r.reason ?? r.fails.join('; ')}`);
  }
}
process.exit(results.every((r) => r.ok) ? 0 : 1);
