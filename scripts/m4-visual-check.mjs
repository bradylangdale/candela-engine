#!/usr/bin/env node
// M4 golden visual gate (#179): apps/web/m4-demo.html drives the
// Pyodide physics/light examples and draws the physics readback onto
// the 2D #scene canvas (fixed 480x270). The draw is deterministic
// (fixed-step ticks from fixed spawns), so screenshot #scene on
// desktop 960x540 + phone 390x844 DPR 2 and diff against
// tests/visual/golden/m4-<lane>.png with pixelmatch (threshold 0.1,
// pass if diff ratio < 0.1%). Waits for window.__candelaPython.ok ===
// true (the full gate: physics ticks/collisions, light, hot reload).
//   node scripts/m4-visual-check.mjs [--lane desktop|phone|all]
//     [--golden-dir DIR] [--out-dir DIR] [--out FILE] [--timeout-ms N]
//     [--threshold N] [--max-diff-ratio N] [--update-golden] [--no-stability]
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import { launchOptions } from './harness.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const has = (name) => args.includes(`--${name}`);
const laneArg = opt('lane', 'all');
const goldenDir = opt('golden-dir', 'tests/visual/golden');
const outDir = opt('out-dir', 'm4-visual-check');
const out = opt('out', 'm4-visual-check.json');
const timeoutMs = Number(opt('timeout-ms', '120000')); // Pyodide CDN load is the long pole
const threshold = Number(opt('threshold', '0.1'));
const maxDiffRatio = Number(opt('max-diff-ratio', '0.001'));
const updateGolden = has('update-golden');
const stability = !has('no-stability');
if (!['desktop', 'phone', 'all'].includes(laneArg)) { console.error(`--lane must be desktop|phone|all, got ${laneArg}`); process.exit(2); }
mkdirSync(outDir, { recursive: true });
mkdirSync(goldenDir, { recursive: true });

let puppeteer, pixelmatch, PNG;
try {
  puppeteer = (await import('puppeteer-core')).default;
  pixelmatch = (await import('pixelmatch')).default;
  ({ PNG } = await import('pngjs'));
} catch (e) {
  console.error(`m4-visual-check: missing dependency (${e.message})\nRun: npm install --no-save --no-package-lock puppeteer-core pixelmatch pngjs`);
  process.exit(2);
}

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.py': 'text/plain' };
const server = createServer((req, res) => {
  // Gate page fetches bare 'physics-sandbox.py' / 'light-playground.py'
  // relative to /apps/web/, but they live in examples/ at the repo root
  // (same mapping as scripts/m4-demo-check.mjs). Without this the fetch
  // 404s, __candelaPython becomes {ok:false} and the ok===true wait below
  // times out instead of failing with the fetch error.
  const _pn = new URL(req.url, 'http://x').pathname; const reqPath = _pn.startsWith('/') ? _pn.slice(1) : _pn;
  if (['physics-sandbox.py', 'light-playground.py'].includes(reqPath.split('/').pop())) {
    const ex = join(root, 'examples', reqPath.split('/').pop());
    if (existsSync(ex)) { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(readFileSync(ex)); return; }
  }
  let path = normalize(join(root, reqPath));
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

async function capture(browser, lane) {
  const page = await browser.newPage();
  await page.setViewport(LANES[lane].viewport);
  // Offline/sandboxed runners: CANDELA_PYODIDE_DIR points at a local
  // pyodide npm package; CDN requests are served from it (#217).
  const pyodideDir = process.env.CANDELA_PYODIDE_DIR;
  if (pyodideDir) {
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      const prefix = 'https://cdn.jsdelivr.net/pyodide/v0.27.4/full/';
      if (url.startsWith(prefix)) {
        const file = join(pyodideDir, url.slice(prefix.length).split(/[?#]/)[0]);
        if (existsSync(file)) {
          const type = file.endsWith('.wasm') ? 'application/wasm'
            : file.endsWith('.json') ? 'application/json'
            : file.endsWith('.zip') ? 'application/zip'
            : 'text/javascript';
          req.respond({ status: 200, contentType: type, headers: { 'Access-Control-Allow-Origin': '*' }, body: readFileSync(file) });
          return;
        }
      }
      req.continue();
    });
  }
  const entry = { name: `m4-${lane}`, lane, viewport: LANES[lane].viewport, ok: false, failures: [], candela: null };
  try {
    await page.goto(`${base}/apps/web/m4-demo.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => window.__candelaPython !== undefined, { timeout: timeoutMs });
    entry.candela = await page.evaluate(() => window.__candela);
    const L = entry.candela || {};
    if (!L.ok) entry.failures.push(`__candela.ok=${L.ok}`);
    if (L.error) entry.failures.push(`__candela.error=${L.error}`);
    if (L.python && L.python.physics) {
      if (!(L.python.physics.ticks >= 30)) entry.failures.push(`physics ticks=${L.python.physics.ticks} < 30`);
      if (!(L.python.physics.collisions > 0)) entry.failures.push(`physics collisions=${L.python.physics.collisions}`);
      if (!(L.python.physics.forces > 0)) entry.failures.push(`physics forces=${L.python.physics.forces}`);
    } else entry.failures.push('no physics report in __candela.python');
    const el = await page.$('#scene');
    if (!el) entry.failures.push('no #scene canvas');
    else {
      entry.png = await el.screenshot();
      // Reject a blank capture: a solid #111 canvas would diff 1.0
      // against a real golden, but a blank golden would pass itself.
      const img = PNG.sync.read(Buffer.from(entry.png));
      let nonBg = 0; const seen = new Set();
      for (let i = 0; i < img.data.length; i += 4) {
        seen.add(`${img.data[i]},${img.data[i+1]},${img.data[i+2]}`);
        if (!(img.data[i] === 17 && img.data[i+1] === 17 && img.data[i+2] === 17)) nonBg++;
      }
      entry.sample = { w: img.width, h: img.height, nonBgPixels: nonBg, uniqueColors: seen.size };
      if (seen.size <= 1) entry.failures.push(`canvas has ${seen.size} unique color(s) — blank capture`);
      if (nonBg < 100) entry.failures.push(`non-bg pixels=${nonBg} < 100 (bodies not drawn?)`);
    }
  } catch (e) {
    entry.failures.push(`exception: ${e.message}`);
  }
  await page.close();
  return entry;
}

const results = [];
const lanes = laneArg === 'all' ? ['desktop', 'phone'] : [laneArg];
const browser = await puppeteer.launch(launchOptions('webgl2', process.env.CHROME_PATH));
try {
  for (const lane of lanes) {
    const goldenPath = join(goldenDir, `m4-${lane}.png`);
    const actualPath = join(outDir, `m4-${lane}-actual.png`);
    const entry = { name: `m4-${lane}`, lane, viewport: LANES[lane].viewport, ok: false, failures: [], candela: null, diffRatio: null, diffPixels: null, totalPixels: null, stabilityRatio: null, actual: actualPath, golden: goldenPath, expected: null, diff: null, updateGolden: updateGolden || null };
    const first = await capture(browser, lane);
    entry.candela = first.candela;
    entry.failures.push(...first.failures);
    if (!first.png) { entry.failures.push('no capture produced'); results.push(entry); continue; }
    writeFileSync(actualPath, first.png);
    if (updateGolden) {
      if (stability) {
        const second = await capture(browser, lane);
        entry.failures.push(...second.failures.map((f) => `stability-run: ${f}`));
        if (second.png) {
          const s2 = diffPng(first.png, second.png);
          entry.stabilityRatio = +s2.ratio.toFixed(6);
          if (s2.sizeMismatch) entry.failures.push(`stability size mismatch: ${s2.sizeMismatch}`);
          else if (s2.ratio >= maxDiffRatio) entry.failures.push(`stability diff ratio=${s2.ratio.toFixed(6)} >= ${maxDiffRatio} (two back-to-back captures differ)`);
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
          const expPath = join(outDir, `m4-${lane}-expected.png`);
          const diffPath = join(outDir, `m4-${lane}-diff.png`);
          copyFileSync(goldenPath, expPath); entry.expected = expPath;
          if (d.diffBuffer) { writeFileSync(diffPath, d.diffBuffer); entry.diff = diffPath; }
        }
      }
    }
    entry.ok = entry.failures.length === 0;
    results.push(entry);
  }
} finally { await browser.close(); }
server.close();
const ok = results.every((r) => r.ok);
const report = { when: new Date().toISOString(), ok, results };
writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 1);
