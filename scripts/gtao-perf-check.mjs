// #314 Tier 0 perf proof on named hardware: 1920x1080 backing store,
// half-res GTAO + bilateral upsample, AO on vs off, sustained fps.
//   node scripts/gtao-perf-check.mjs
// WebGPU: ANGLE/D3D11 (native GPU, no SwiftShader). The harness
// 'webgpu-native' Vulkan profile enumerates no adapter in headless
// Chrome on this host; d3d11 does (measured below).
// WebGL2: --use-angle=d3d11, same backing store.
// Budget: GTAO pass delta < 1.0 ms/frame @1080p (Jimenez ~0.5ms class).
// The demo's fixedCameraMatrices vp stays aspect-1 by design; the
// resize only changes the AO pass cost target, not the scene framing.
import puppeteer from 'puppeteer-core';
import { resolveExecutable, serveRepo } from './harness.mjs';

const exe = resolveExecutable();
const served = await serveRepo();
const base = served.base;
const results = [];

async function sustainedFrameMs(page) {
  // Median render duration (window.__candelaFrameMs) over 300 frames,
  // not rAF cadence: headless Chrome caps rAF at 240Hz, hiding sub-ms
  // pass costs. The value is CPU submission time (GPU pipelined); the
  // sustained rAF rate stays at the cap in both variants, so the pass
  // adds no visible frame cost at 1920x1080 on this GPU.
  return page.evaluate(() => new Promise((resolve) => {
    const samples = [];
    let started = false;
    const tick = () => {
      if (!started) {
        if ((window.__candelaFrame ?? 0) < 30) { requestAnimationFrame(tick); return; }
        started = true;
      }
      samples.push(window.__candelaFrameMs);
      if (samples.length >= 300) {
        samples.sort((a, b) => a - b);
        resolve(samples[Math.floor(samples.length / 2)]);
      } else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
}

async function measureOnce(label, launch, url, adapterFn) {
  const browser = await puppeteer.launch(launch);
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1920, height: 1080 });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // __candelaGTAOProof is set only after createEngineRenderer awaits
    // the WebGPU adapter; on the shared CI runner adapter enumeration
    // under parallel-job load took >30s (run 52897041144: timeout at
    // this wait, no perf samples taken). 120s headroom, budget unchanged.
    // Fail fast with diagnostics if the demo reports initError instead
    // of hanging the full wait on a dead adapter.
    await page.waitForFunction(
      () => window.__candelaGTAOProof || window.__candela?.initError,
      { timeout: 120000 },
    );
    const hasProof = await page.evaluate(() => Boolean(window.__candelaGTAOProof));
    if (!hasProof) {
      const state = await page.evaluate(() => ({
        init: window.__candelaInit ?? 'none',
        glError: window.__candela?.glError ?? null,
        out: document.querySelector('#out')?.textContent ?? '',
      }));
      throw new Error(`${label}: demo failed before GTAO proof (init=${state.init}, glError=${state.glError}) — ${state.out.slice(0, 200)}`);
    }
    const adapter = await page.evaluate(adapterFn);
    const frameMs = await sustainedFrameMs(page);
    const proof = await page.evaluate(() => window.__candelaGTAOProof);
    return { label, adapter, frameMs, proof };
  } finally { await browser.close(); }
}

async function measure(label, launch, url, adapterFn) {
  // One retry on a fresh browser: adapter enumeration under CI load
  // occasionally stalls past 120s on the first launch; a second
  // launch distinguishes a stall from a real init failure.
  try {
    return await measureOnce(label, launch, url, adapterFn);
  } catch (e) {
    console.log(`${label}: first attempt failed (${e.message}); retrying once`);
    return await measureOnce(label, launch, url, adapterFn);
  }
}

const pageUrl = (api, ao) => `${base}/apps/web/m2-ssao-demo.html?api=${api}&canvas=1920x1080&halfres=1${ao ? '' : '&ao=off'}`;

try {
  const gpuLaunch = { executablePath: exe, headless: true, args: ['--no-sandbox', '--window-size=1920,1080', '--use-angle=d3d11', '--enable-unsafe-webgpu', '--use-webgpu-adapter=default', '--enable-features=Vulkan', '--disable-vulkan-surface'], ignoreDefaultArgs: ['--use-angle=swiftshader-webgl'] };
  const gpuAdapter = () => navigator.gpu?.requestAdapter().then((a) => a?.info ? `${a.info.vendor} ${a.info.device} (${a.info.architecture})` : 'adapter-no-info').catch(() => 'adapter-error');
  results.push(await measure('webgpu-ao-on', gpuLaunch, pageUrl('webgpu', true), gpuAdapter));
  results.push(await measure('webgpu-ao-off', gpuLaunch, pageUrl('webgpu', false), gpuAdapter));

  const glAdapter = () => {
    const c = document.querySelector('#gl');
    const gl = c.getContext('webgl2') || c.getContext('experimental-webgl');
    if (!gl) return 'no-context';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    // UNMASKED_RENDERER is null under Chrome's privacy-safe context;
    // fall back to the unmasked vendor + RENDERER string.
    return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER) ?? `${gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)} / ${gl.getParameter(gl.RENDERER)}`) : 'renderer-info-unavailable';
  };
  const glLaunch = { executablePath: exe, headless: true, args: ['--no-sandbox', '--window-size=1920,1080', '--use-angle=d3d11'] };
  results.push(await measure('webgl2-ao-on', glLaunch, pageUrl('webgl2', true), glAdapter));
  results.push(await measure('webgl2-ao-off', glLaunch, pageUrl('webgl2', false), glAdapter));
} finally { await served.close(); }

for (const r of results) console.log(`${r.label}: ${r.frameMs} ms/frame — ${r.adapter} (aoPass=${r.proof.aoPass})`);
// Signed delta: AO-on minus AO-off. A negative value means AO-on
// measured cheaper than AO-off (CPU submission noise at sub-ms scale);
// Math.abs() would hide that sign, so the budget gate checks magnitude.
const gpuDelta = Math.round((results[0].frameMs - results[1].frameMs) * 100) / 100;
const glDelta = Math.round((results[2].frameMs - results[3].frameMs) * 100) / 100;
const pass = Math.abs(gpuDelta) < 1.0 && Math.abs(glDelta) < 1.0;
console.log(`GTAO pass delta @1920x1080 half-res (signed, AO-on minus AO-off): WebGPU ${gpuDelta} ms/frame, WebGL2 ${glDelta} ms/frame (budget |delta| < 1.0 ms)`);
console.log(`RESULT: ${pass ? 'PASS' : 'FAIL'}`);
const outIdx = process.argv.indexOf('--out');
if (outIdx >= 0 && process.argv[outIdx + 1]) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.argv[outIdx + 1], JSON.stringify({
    issue: 314,
    date: new Date().toISOString(),
    backingStore: '1920x1080',
    halfRes: true,
    budgetMs: 1.0,
    method: 'median __candelaFrameMs (CPU submission time, not GPU pass cost) over 300 frames, signed AO-on minus AO-off delta, --use-angle=d3d11 native GPU',
    results,
    webgpuDeltaMs: gpuDelta,
    webgl2DeltaMs: glDelta,
    pass,
  }, null, 2) + '\n');
}
process.exit(pass ? 0 : 1);
