#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs';

// Launch-profile harness (#93): one launch function for the WebGL2 and
// WebGPU lanes, flag sets as constants. All lanes drive the same
// puppeteer-core driver over the runner's preinstalled Chrome
// (CHROME_PATH override, same as scripts/desktop-nightly.mjs) — no
// second driver. Profiles are Chromium's own presets
// (third_party/blink/web_tests/FlagSpecificConfig: `webgpu-swiftshader`)
// plus the Linux Vulkan variant (agent-browser `--webgpu` preset).
//
// WebGL2 lane: SwiftShader ANGLE, keep `--disable-gpu` (software only).
// WebGPU lane: `--use-webgpu-adapter=swiftshader`, never benchmarked.
// WebGPU-Vulkan lane: `--use-angle=vulkan --use-vulkan=swiftshader`,
// needs a Vulkan loader/ICD on the runner (`libvulkan1
// mesa-vulkan-drivers`); puppeteer injects `--use-angle=swiftshader-webgl`
// by default, so `ignoreDefaultArgs` drops it for the Vulkan lane.
// Hardware lane is explicit and labelled, never the default.
export const WEBGL2_ARGS = [
  '--no-sandbox',
  '--disable-gpu',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--window-size=960,540',
];

export const WEBGPU_ARGS = [
  '--no-sandbox',
  '--enable-unsafe-webgpu',
  '--use-webgpu-adapter=swiftshader',
  // SwiftShader ANGLE (not -webgl): the -webgl default never
  // enumerates a Dawn adapter on the second Chrome instance in CI
  // (warmup 32 attempts, both presented legs `no adapter`).
  '--use-angle=swiftshader',
  '--enable-dawn-features=allow_unsafe_apis',
  '--disable-dawn-features=use_dxc',
  '--enable-webgpu-developer-features',
  '--use-gpu-in-tests',
  '--enable-accelerated-2d-canvas',
  '--window-size=960,540',
];

export const WEBGPU_VULKAN_ARGS = [
  '--no-sandbox',
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--disable-vulkan-surface',
  '--window-size=960,540',
];

export const WEBGPU_NATIVE_ARGS = [
  '--no-sandbox',
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--use-vulkan=native',
  '--use-webgpu-adapter=default',
  '--disable-vulkan-surface',
  '--window-size=960,540',
];

export const PROFILES = {
  webgl2: { args: WEBGL2_ARGS, ignoreDefaultArgs: [] },
  webgpu: { args: WEBGPU_ARGS, ignoreDefaultArgs: ['--use-angle=swiftshader-webgl'] },
  'webgpu-vulkan': {
    args: WEBGPU_VULKAN_ARGS,
    // Puppeteer's default `--use-angle=swiftshader-webgl` would override
    // `--use-angle=vulkan`; drop it so the Vulkan ANGLE backend wins.
    ignoreDefaultArgs: ['--use-angle=swiftshader-webgl'],
  },
  'webgpu-native': {
    args: WEBGPU_NATIVE_ARGS,
    ignoreDefaultArgs: ['--use-angle=swiftshader-webgl'],
  },
};

export function resolveExecutable(executablePath) {
  if (executablePath) return executablePath;
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  // Puppeteer checks executablePath with existsSync — a bare
  // `google-chrome-stable` resolves relative to cwd and is never found,
  // even when /usr/bin/google-chrome-stable is in PATH.
  for (const candidate of ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome']) {
    if (existsSync(candidate)) return candidate;
  }
  return 'google-chrome-stable';
}

export function launchOptions(profile, executablePath, windowSize, extraArgs = []) {
  const p = PROFILES[profile];
  if (!p) throw new Error(`unknown launch profile: ${profile}`);
  const args = [...p.args, ...extraArgs];
  if (windowSize) {
    const i = args.findIndex((a) => a.startsWith('--window-size='));
    if (i >= 0) args[i] = `--window-size=${windowSize}`;
  }
  return {
    executablePath: resolveExecutable(executablePath),
    headless: true,
    args,
    ignoreDefaultArgs: [...p.ignoreDefaultArgs],
  };
}

// Adapter truth: never assert "WebGPU present" from `'gpu' in navigator`.
// `adapter.info` is present in Chrome 114+; older builds expose only
// isFallbackAdapter. Record what was actually requested and returned.
export function summarizeAdapter(adapter, powerPreference) {
  const info = adapter?.info ?? {};
  return {
    present: Boolean(adapter),
    powerPreference: powerPreference ?? null,
    vendor: info.vendor ?? null,
    device: info.device ?? null,
    architecture: info.architecture ?? null,
    isFallbackAdapter: adapter?.isFallbackAdapter ?? null,
  };
}

// `requestAdapter()` null is conflated in spikes/m0: cold-start GPU
// process, missing Vulkan loader/ICD, and headless-shell flag gaps all
// read the same. Retry once (cold-start), then fail with an explicit
// reason, never a bare "no WebGPU".
export function classifyAdapterNull(attempts) {
  return (
    `requestAdapter() returned null after ${attempts} attempt(s) — ` +
    'cold-start GPU process, missing Vulkan loader/ICD, or missing ' +
    '--enable-unsafe-webgpu / --use-webgpu-adapter flags (not "no WebGPU")'
  );
}

const SOFTWARE_ADAPTER_STRINGS = [
  'swiftshader', 'llvmpipe', 'lavapipe', 'softpipe',
  'microsoft basic', 'basic display', 'basic render',
  'software',
];

export function isSoftwareAdapter(summary) {
  if (summary.isFallbackAdapter === true) return true;
  for (const field of [summary.vendor, summary.device, summary.architecture]) {
    if (typeof field !== 'string') continue;
    const haystack = field.toLowerCase();
    if (SOFTWARE_ADAPTER_STRINGS.some((s) => haystack.includes(s))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------
// #244 S2 shared headless harness: static serving, arg parsing,
// pageerror collection, frame/state waits, pixel sampling. Before
// this, 22/25 check scripts hand-rolled a static server (MIME table +
// createServer), 11 copied the same opt() parser, and 18/25 installed
// no pageerror listener. New/migrated checks import from here; the
// pure helpers are unit-tested in harness.test.mjs.
// ---------------------------------------------------------------------
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repo root (parent of scripts/). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** `--name value` option from argv (default process.argv.slice(2)). */
export function opt(name, dflt, argv = process.argv.slice(2)) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
}

/** Boolean `--name` flag from argv. */
export function hasFlag(name, argv = process.argv.slice(2)) {
  return argv.includes(`--${name}`);
}

export const MIME_TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm',
  '.gltf': 'application/json', '.bin': 'application/octet-stream',
  '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

/**
 * Serve a directory as plain static files on an ephemeral localhost
 * port. Exact-file only (no extensionless/directory resolution beyond
 * a trailing-slash index.html — GitHub Pages semantics). Returns
 * { server, base, close() }.
 */
export async function serveDir(dir) {
  const root = resolve(dir);
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname)
      .replace(/^\/+/, '');
    let file = normalize(join(root, urlPath));
    if (urlPath === '' || urlPath.endsWith('/')) file = join(file, 'index.html');
    if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[extname(file)] || 'application/octet-stream',
    });
    res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Serve the repo tree (the common case for demo checks). */
export function serveRepo() {
  return serveDir(REPO_ROOT);
}

/**
 * Collect uncaught page errors. Every check should install this and
 * fail on a non-empty list — a demo that throws after publishing its
 * contract otherwise passes (#244 audit finding 9).
 */
export function collectPageErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message || e)));
  return errors;
}

/**
 * Wait for `count` animation frames in the page (presented-frame
 * cadence), replacing fixed sleep()s that flake under load. Rejects
 * after timeoutMs with a labelled error.
 */
export async function waitForFrames(page, count, timeoutMs = 30000) {
  await page.evaluate(
    (n, timeout) => new Promise((resolvePromise, reject) => {
      const deadline = setTimeout(
        () => reject(new Error(`waitForFrames(${n}) timed out after ${timeout}ms`)),
        timeout,
      );
      let seen = 0;
      const tick = () => {
        seen++;
        if (seen >= n) { clearTimeout(deadline); resolvePromise(seen); }
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }),
    count,
    timeoutMs,
  );
}

/**
 * Pure pixel statistics over an RGBA buffer (row-major, 4 bytes/px).
 * bg is [r,g,b]; a pixel is background when every channel is within
 * tolerance of bg. distinct counts exact RGB triples; tones counts
 * 32-step quantised triples (flat-shaded face counting). meanLum is
 * Rec.601 luma over all pixels.
 */
export function pixelStats(data, width, height, { bg = [0, 0, 0], tolerance = 8 } = {}) {
  const total = width * height;
  let nonBg = 0;
  let lumSum = 0;
  const distinct = new Set();
  const tones = new Set();
  for (let i = 0; i < total; i++) {
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
    if (Math.abs(r - bg[0]) > tolerance ||
        Math.abs(g - bg[1]) > tolerance ||
        Math.abs(b - bg[2]) > tolerance) nonBg++;
    lumSum += 0.299 * r + 0.587 * g + 0.114 * b;
    distinct.add((r << 16) | (g << 8) | b);
    tones.add(((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5));
  }
  return {
    width, height, total, nonBg,
    nonBgRatio: total ? nonBg / total : 0,
    distinct: distinct.size,
    tones: tones.size,
    meanLum: total ? lumSum / total : 0,
  };
}

/**
 * #244 S3 presented-canvas leg: screenshot the canvas ELEMENT (what a
 * visitor actually sees — compositor output, not offscreen readback)
 * and return pixelStats for it. Generalises m2-ibl-check's presented
 * leg. Needs pngjs (visual workflow installs it); throws a labelled
 * error when absent so a workflow missing the dep fails loudly, not
 * silently. opts.bg defaults to the demo clear colour approx.
 */
export async function presentedCanvasStats(page, selector = '#gl', opts = {}) {
  const el = await page.$(selector);
  if (!el) throw new Error(`presentedCanvasStats: no element ${selector}`);
  const png = await el.screenshot();
  let PNG;
  try {
    ({ PNG } = await import('pngjs'));
  } catch {
    throw new Error(
      'presentedCanvasStats needs pngjs — add it to the workflow install step ' +
      '(npm install --no-save --no-package-lock puppeteer-core pngjs)');
  }
  const img = PNG.sync.read(Buffer.from(png));
  return pixelStats(img.data, img.width, img.height, opts);
}
