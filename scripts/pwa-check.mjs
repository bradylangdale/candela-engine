#!/usr/bin/env node
// M5-1 (#194) PWA proof: builds nothing — serves a built _site tree and
// asserts the installable shell:
//   1. manifest.webmanifest parses with name/short_name, standalone,
//      start_url + scope, and 192/512 maskable icons that fetch 200;
//   2. the start_url demo registers the service worker
//      (window.__lumenPwa.registered) and exposes the deferred
//      beforeinstallprompt capture (install());
//   3. counters identical online vs offline: after first load, network is
//      killed (page.setOffline) and the start_url demo reloads from the
//      precache with __lumenTriangles == 3952 and __lumenDrawCalls == 4;
//   4. shell first paint does not block on Pyodide: no pyodide request
//      is seen before the demo reports ready.
//   node scripts/pwa-check.mjs [--site _site] [--out pwa-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const siteArg = process.argv.includes('--site')
  ? process.argv[process.argv.indexOf('--site') + 1] : '_site';
const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'pwa-check.json';
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const site = resolve(root, siteArg);

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.css': 'text/css', '.gltf': 'application/json',
  '.bin': 'application/octet-stream', '.py': 'text/plain' };
const server = createServer((req, res) => {
  let reqPath = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '');
  if (reqPath === '' || reqPath.endsWith('/')) reqPath += 'index.html';
  const path = normalize(join(site, reqPath));
  if (!path.startsWith(site) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const record = { url: `${base}/demos/smoke/`, ok: false, failures: [], report: null };
const fail = (msg) => record.failures.push(msg);

// Chrome resolution: CI uses google-chrome-stable (harness default);
// locally honour CHROME_PATH / the standard Windows install location.
const chromeCandidates = [process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p)) ?? undefined;

const browser = await puppeteer.launch(launchOptions('webgl2', chromePath));
try {
  const page = await browser.newPage();
  const pyodideBeforeReady = [];
  let readySeen = false;
  page.on('request', (req) => {
    if (!readySeen && /pyodide/i.test(req.url())) pyodideBeforeReady.push(req.url());
  });

  // --- online: manifest + SW registration + counters ---
  await page.goto(`${base}/demos/smoke/`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.waitForFunction(() => window.__lumenPwa?.registered === true, { timeout: 60000 });
  await page.waitForFunction(() => window.__lumenTriangles !== undefined, { timeout: 120000 });
  readySeen = true;
  const online = await page.evaluate(() => ({
    triangles: window.__lumenTriangles,
    drawCalls: window.__lumenDrawCalls,
    installFn: typeof window.__lumenPwa.install === 'function',
  }));
  if (online.triangles !== 3952) fail(`online __lumenTriangles=${online.triangles} != 3952`);
  if (online.drawCalls !== 4) fail(`online __lumenDrawCalls=${online.drawCalls} != 4`);
  if (!online.installFn) fail('window.__lumenPwa.install missing');

  const manifest = await page.evaluate(async () => {
    const link = document.querySelector('link[rel="manifest"]');
    const r = await fetch(new URL(link.getAttribute('href'), location.href));
    return { status: r.status, body: await r.json() };
  });
  const m = manifest.body ?? {};
  if (manifest.status !== 200) fail(`manifest status=${manifest.status}`);
  if (!m.name || !m.short_name) fail('manifest missing name/short_name');
  if (m.display !== 'standalone') fail(`manifest display=${m.display}`);
  if (!m.start_url || !m.scope) fail('manifest missing start_url/scope');
  const sizes = (m.icons ?? []).map((i) => i.sizes);
  for (const want of ['192x192', '512x512']) {
    if (!sizes.includes(want)) fail(`manifest icons missing ${want}`);
  }
  for (const icon of m.icons ?? []) {
    const r = await page.evaluate(async (src) => {
      const link = document.querySelector('link[rel="manifest"]');
      const manifestUrl = new URL(link.getAttribute('href'), location.href);
      return (await fetch(new URL(src, manifestUrl))).status;
    }, icon.src);
    if (r !== 200) fail(`icon ${icon.src} status=${r}`);
  }
  if (pyodideBeforeReady.length) fail(`pyodide requested before ready: ${pyodideBeforeReady.join(', ')}`);

  // --- offline: kill network after first load, reload the shell ---
  // Wait for the worker to activate and precache before cutting network.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(async () => {
    const keys = await caches.keys();
    if (!keys.includes('lumen-shell-v1')) return false;
    const entries = await (await caches.open('lumen-shell-v1')).keys();
    return entries.some((r) => r.url.endsWith('/demos/smoke/index.html'));
  }, { timeout: 60000 });
  const cdp = await page.createCDPSession();
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await page.goto(`${base}/demos/smoke/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => window.__lumenTriangles !== undefined, { timeout: 60000 });
  const offline = await page.evaluate(() => ({
    triangles: window.__lumenTriangles, drawCalls: window.__lumenDrawCalls,
  }));
  if (offline.triangles !== online.triangles) fail(`offline triangles=${offline.triangles} != online ${online.triangles}`);
  if (offline.drawCalls !== online.drawCalls) fail(`offline drawCalls=${offline.drawCalls} != online ${online.drawCalls}`);
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

  record.report = { online, offline, manifest: { name: m.name, display: m.display, start_url: m.start_url, icons: sizes } };
} catch (e) {
  fail(String(e?.message ?? e));
} finally {
  await browser.close().catch(() => {});
  server.close();
}
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
