#!/usr/bin/env node
// Static demo gate (#190): build the docs site, serve the built output
// as plain static files (GitHub Pages semantics — exact file only, no
// extensionless or directory-index resolution beyond an explicit
// trailing-slash index.html), and load every demo under demos/ in a
// headless WebGL2/SwiftShader browser. Asserts each demo leaves
// "running…", reports its __lumen / *_JSON / READY contract (or a clean
// no-adapter report), and makes no local request that 404s or fails —
// the class of breakage that silently killed demos/smoke (#46, missing
// shared.js) and demos/m3 (#187, extensionless Rapier imports) while
// every repo-tree check stayed green.
//   python3 scripts/build-docs.py --out _site
//   node scripts/static-demo-check.mjs --site _site [--out static-demo-check.json]
// No repo dependency: puppeteer-core + preinstalled Chrome (CHROME_PATH).
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const opt = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const site = resolve(opt('site', '_site'));
const out = opt('out', 'static-demo-check.json');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.gltf': 'application/json', '.bin': 'application/octet-stream', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg' };

if (!existsSync(join(site, 'demos'))) {
  console.error(`static-demo-check: no demos/ under ${site} — run scripts/build-docs.py --out ${site} first`);
  process.exit(2);
}
const demos = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p);
    else if (entry.endsWith('.html') && readFileSync(p, 'utf8').includes('<pre id="out">running')) demos.push(p);
  }
};
walk(join(site, 'demos'));
demos.sort();

// Strict static server: exact file, or index.html for a trailing-slash
// directory URL (Pages behaviour). No extensionless resolution.
const server = createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  let file = join(site, urlPath);
  if (urlPath.endsWith('/')) file = join(file, 'index.html');
  if (!file.startsWith(site) || !existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME['.' + file.split('.').pop()] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

async function checkDemo(browser, path) {
  const rel = path.slice(join(site, 'demos').length + 1).replaceAll('\\', '/');
  const entry = { demo: `demos/${rel}`, ok: false, failures: [], out: null, lumenKeys: [] };
  const page = await browser.newPage();
  const pageErrors = [];
  const badRequests = [];
  // Only module assets are gate-fatal: demos append to #out (never
  // replace "running…"), and data fetches fall back by design (smoke
  // tries ../../packages/.../suzanne.gltf, then the sibling copy), so
  // a 404 on .gltf/.bin/favicon is a tried fallback, not a breakage.
  const isModuleAsset = (u) => /\.(js|mjs|html|json|wasm|css)(?:[?#].*)?$/.test(u);
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
  page.on('requestfailed', (r) => {
    if (r.url().startsWith(base) && isModuleAsset(r.url())) badRequests.push(`${r.url()} (${r.failure()?.errorText || 'failed'})`);
  });
  page.on('response', (r) => {
    if (r.url().startsWith(base) && r.status() >= 400 && isModuleAsset(r.url())) badRequests.push(`${r.url()} HTTP ${r.status()}`);
  });
  const timeout = rel.includes('pyodide') ? 120000 : 60000;
  try {
    await page.goto(`${base}/demos/${rel}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction(() => {
      const o = document.querySelector('#out');
      // Terminal state, not first append: demos log() incrementally
      // (heap start, platform lines), then publish window.__lumen*
      // and a *_JSON / READY line. Some demos seed window.__lumen at
      // frame 0, so require frame>=1 / ok, or a __lumen* sibling key.
      const L = window.__lumen;
      const lumenDone = (L && (L.frame >= 1 || L.ok === true)) ||
        Object.keys(window).some((k) => k.startsWith('__lumen') && k !== '__lumen');
      return lumenDone || (o && /_JSON|READY/.test(o.textContent));
    }, { timeout }, 0);
    entry.out = (await page.evaluate(() => document.querySelector('#out')?.textContent || '')).slice(0, 300);
    entry.lumenKeys = await page.evaluate(() =>
      Object.keys(window).filter((k) => k.startsWith('__lumen')));
    if (pageErrors.length) entry.failures.push(`pageerror: ${pageErrors.join(' | ')}`);
    if (badRequests.length) entry.failures.push(`local request failures: ${badRequests.join(' | ')}`);
    if (!entry.lumenKeys.length && !/_JSON|READY/.test(entry.out || '')) {
      entry.failures.push('no __lumen contract and no *_JSON/READY report in #out');
    }
  } catch (e) {
    entry.failures.push(`exception: ${e.message}`);
    entry.out = (await page.evaluate(() => document.querySelector('#out')?.textContent || '').catch(() => '')).slice(0, 300);
    if (pageErrors.length) entry.failures.push(`pageerror: ${pageErrors.join(' | ')}`);
    if (badRequests.length) entry.failures.push(`local request failures: ${badRequests.join(' | ')}`);
  }
  await page.close();
  entry.ok = entry.failures.length === 0;
  return entry;
}

const browser = await puppeteer.launch(launchOptions('webgl2'));
const results = [];
for (const path of demos) {
  const r = await checkDemo(browser, path);
  results.push(r);
  console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.demo}${r.failures.length ? ' — ' + r.failures.join('; ') : ''}`);
}
await browser.close();
server.close();
const record = { when: new Date().toISOString(), site, demos: results, ok: results.length > 0 && results.every((r) => r.ok) };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(`static-demo-check: ${results.filter((r) => r.ok).length}/${results.length} demos ok`);
process.exit(record.ok ? 0 : 1);
