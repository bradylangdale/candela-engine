#!/usr/bin/env node
// M5-1 (#194) PWA proof: builds nothing — serves a built _site tree and
// asserts the installable shell:
//   1. manifest.webmanifest parses with name/short_name, standalone,
//      start_url + scope, and 192/512 maskable icons that fetch 200;
//   2. the start_url demo registers the service worker
//      (window.__candelaPwa.registered) and exposes the deferred
//      beforeinstallprompt capture (install());
//   3. counters identical online vs offline: after first load, network is
//      killed (page.setOffline) and the start_url demo reloads from the
//      precache with __candelaTriangles == 3952 and __candelaDrawCalls == 4;
//   4. shell first paint does not block on Pyodide: no pyodide request
//      is seen before the demo reports ready;
//   5. install leg gated: install() is safe with no prompt, then a synthetic
//      beforeinstallprompt is captured and install() calls prompt();
//   6. Pyodide warm load reported: the M0 pyodide demo is run twice and the
//      second (warm) worker load must be < 2 s;
//   7. online + offline screenshots saved next to --out (CI artifact).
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
  await page.waitForFunction(() => window.__candelaPwa?.registered === true, { timeout: 60000 });
  await page.waitForFunction(() => window.__candelaTriangles !== undefined, { timeout: 120000 });
  readySeen = true;
  const online = await page.evaluate(() => ({
    triangles: window.__candelaTriangles,
    drawCalls: window.__candelaDrawCalls,
    installFn: typeof window.__candelaPwa.install === 'function',
  }));
  if (online.triangles !== 3952) fail(`online __candelaTriangles=${online.triangles} != 3952`);
  if (online.drawCalls !== 4) fail(`online __candelaDrawCalls=${online.drawCalls} != 4`);
  if (!online.installFn) fail('window.__candelaPwa.install missing');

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

  // --- install leg: headless Chrome never fires a real beforeinstallprompt
  // (no installable-criteria prompt UI), so gate the capture/call path with
  // a synthetic event carrying a stub prompt(). No-prompt install() must be
  // a safe false; after the event, deferredPrompt is set and install()
  // returns true and calls prompt(). Standalone context itself cannot be
  // launched headless — manifest display=standalone (checked above) plus
  // start_url counters online/offline are the standalone proof.
  const install = await page.evaluate(() => {
    const initialDeferred = window.__candelaPwa.deferredPrompt != null;
    const before = initialDeferred ? null : window.__candelaPwa.install();
    let called = false;
    const ev = new Event('beforeinstallprompt');
    ev.prompt = () => { called = true; };
    window.dispatchEvent(ev);
    const captured = window.__candelaPwa.deferredPrompt === ev;
    const ret = window.__candelaPwa.install();
    return { initialDeferred, noPromptReturned: before, captured, installReturned: ret, promptCalled: called };
  });
  if (install.noPromptReturned !== null && install.noPromptReturned !== false) fail(`install() with no prompt returned ${install.noPromptReturned}`);
  if (!install.captured) fail('beforeinstallprompt not captured into __candelaPwa.deferredPrompt');
  if (install.installReturned !== true) fail('install() after capture did not return true');
  if (!install.promptCalled) fail('install() did not call deferredPrompt.prompt()');

  const shotDir = out.includes('/') ? out.slice(0, out.lastIndexOf('/') + 1) : '';
  await page.screenshot({ path: `${shotDir}pwa-smoke-online.png` }).catch((e) => fail(`online screenshot: ${e.message}`));

  // --- offline: kill network after first load, reload the shell ---
  // Wait for the worker to activate and precache before cutting network.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(async () => {
    const keys = await caches.keys();
    if (!keys.includes('candela-shell-v1')) return false;
    const entries = await (await caches.open('candela-shell-v1')).keys();
    return entries.some((r) => r.url.endsWith('/demos/smoke/index.html'));
  }, { timeout: 60000 });
  const cdp = await page.createCDPSession();
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await page.goto(`${base}/demos/smoke/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => window.__candelaTriangles !== undefined, { timeout: 60000 });
  const offline = await page.evaluate(() => ({
    triangles: window.__candelaTriangles, drawCalls: window.__candelaDrawCalls,
  }));
  if (offline.triangles !== online.triangles) fail(`offline triangles=${offline.triangles} != online ${online.triangles}`);
  if (offline.drawCalls !== online.drawCalls) fail(`offline drawCalls=${offline.drawCalls} != online ${online.drawCalls}`);
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await page.screenshot({ path: `${shotDir}pwa-smoke-offline.png` }).catch((e) => fail(`offline screenshot: ${e.message}`));

  // --- Pyodide warm load: run the M0 pyodide demo twice in this browser;
  // the second run is warm (CDN HTTP cache populated by the first). Report
  // both worker-side loadMs; the warm one must be < 2 s.
  const pyodideRun = async () => {
    await page.goto(`${base}/demos/m0/pyodide.html`, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction(() => window.__candelaPyodide__ !== undefined, { timeout: 120000 });
    return page.evaluate(() => ({ ok: window.__candelaPyodide__.ok, loadMs: window.__candelaPyodide__.loadMs, onePlusOne: window.__candelaPyodide__['1+1'], error: window.__candelaPyodide__.error }));
  };
  const pyodideCold = await pyodideRun();
  const pyodideWarm = await pyodideRun();
  if (!pyodideCold.ok) fail(`pyodide cold run failed: ${pyodideCold.error}`);
  if (pyodideCold.onePlusOne !== 2) fail(`pyodide cold 1+1=${pyodideCold.onePlusOne}`);
  if (!pyodideWarm.ok) fail(`pyodide warm run failed: ${pyodideWarm.error}`);
  if (pyodideWarm.loadMs == null || pyodideWarm.loadMs >= 2000) fail(`pyodide warm loadMs=${pyodideWarm.loadMs} not < 2000`);

  record.report = { online, offline, install, pyodide: { cold: pyodideCold, warm: pyodideWarm }, manifest: { name: m.name, display: m.display, start_url: m.start_url, icons: sizes, standaloneNote: 'headless: no installed-window launch; display=standalone + start_url counters online/offline' } };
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
