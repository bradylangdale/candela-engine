#!/usr/bin/env node
// #195 (M5-2) Tauri desktop proof: no second renderer, no demo fork.
//   1. apps/desktop/src-tauri/tauri.conf.json parses; build.frontendDist
//      resolves (relative to src-tauri) to apps/web, and the main
//      window url is the unchanged demo.html.
//   2. No demo copy under apps/desktop — the shell wraps apps/web only.
//   3. Headless proof that the exact page the shell loads (apps/web/
//      demo.html, served static like frontendDist) paints with the
//      __lumen contract: frame>=30, fps>0, drawCalls===4,
//      triangles===3952, ok===true — counters, not a one-triangle
//      tautology. The same page is what `cargo check` / `tauri build`
//      bundles; the Rust shell adds no renderer.
//   node scripts/tauri-check.mjs [--out tauri-check.json]
import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'tauri-check.json';
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const srcTauri = join(root, 'apps', 'desktop', 'src-tauri');
const web = join(root, 'apps', 'web');
const record = { ok: false, failures: [], config: null, lumen: null };
const fail = (msg) => record.failures.push(msg);

// 1. Config
const conf = JSON.parse(readFileSync(join(srcTauri, 'tauri.conf.json'), 'utf8'));
record.config = conf;
const dist = resolve(srcTauri, conf.build?.frontendDist ?? '');
if (!conf.build?.frontendDist) fail('tauri.conf.json: build.frontendDist missing');
if (normalize(dist) !== normalize(web)) fail(`frontendDist resolves to ${dist}, expected ${web}`);
if (!existsSync(join(dist, 'demo.html'))) fail('frontendDist has no demo.html');
if (!existsSync(join(dist, 'm4-demo.html'))) fail('frontendDist has no m4-demo.html');
const win = conf.app?.windows?.[0];
if (win?.url !== 'demo.html') fail(`main window url=${win?.url}, expected demo.html`);

// 2. No duplicated demo code under apps/desktop
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? (e.name === 'target' || e.name === 'node_modules' ? [] : walk(join(d, e.name)))
    : [join(d, e.name)]);
for (const f of walk(join(root, 'apps', 'desktop'))) {
  if (/(^|\/)demo\.html$/.test(f) || /(^|\/)shared\.js$/.test(f)) fail(`duplicated demo file in shell: ${f}`);
}

// 3. Headless proof of the page the shell loads. Serve from the repo
// root (demo.html fetches ../packages/... relative to its URL, same
// as the python http.server the other checks use) and load the same
// /apps/web/demo.html the shell's frontendDist resolves to.
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.css': 'text/css', '.gltf': 'application/json', '.bin': 'application/octet-stream' };
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  const path = normalize(join(root, p));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const chromeCandidates = [process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].filter(Boolean);
const chromePath = chromeCandidates.find((p) => existsSync(p)) ?? undefined;
try {
  const browser = await puppeteer.launch(launchOptions('webgl2', chromePath));
  try {
    const page = await browser.newPage();
    await page.goto(`${base}/apps/web/demo.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => window.__lumenFrame >= 30, { timeout: 60000 });
    const lumen = await page.evaluate(() => window.__lumen);
    record.lumen = lumen;
    if (!(lumen?.fps > 0)) fail(`fps=${lumen?.fps} not >0`);
    if (lumen?.drawCalls !== 4) fail(`drawCalls=${lumen?.drawCalls} != 4`);
    if (lumen?.triangles !== 3952) fail(`triangles=${lumen?.triangles} != 3952`);
    if (lumen?.ok !== true) fail(`ok=${lumen?.ok} != true (error=${lumen?.error ?? 'none'})`);
  } finally { await browser.close(); }
} catch (e) { fail(`headless demo load failed: ${e.message}`); }
finally { server.close(); }
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
