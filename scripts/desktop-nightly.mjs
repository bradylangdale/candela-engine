#!/usr/bin/env node
// Desktop nightly assertion (#46): drive apps/web/demo.html in headless
// Chrome (SwiftShader on the runner) and read the page's debug contract.
// window.__candela is published every frame; wait until __candelaFrame >=
// min-frames (default 30, the frame at which DEMO_JSON/PERF_JSON are
// logged), then assert fps>0, drawCalls===4 and triangles===3952 — the
// exact debug contract (main pass: box 12 + glTF quad 2 + ground 2;
// the shadow pass re-draws box+quad for depth only, not counted), not
// the loose 1..100 budget: a single-triangle regression must fail, not
// pass in range.
// No repo dependency: the workflow installs puppeteer-core with
// `npm install --no-save --no-package-lock puppeteer-core` and uses the
// runner's preinstalled google-chrome-stable (CHROME_PATH override).
// Usage: node scripts/desktop-nightly.mjs [--url URL] [--out FILE]
//        [--min-frames N] [--timeout-ms N]
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import { launchOptions } from './harness.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const url = opt('url', 'http://127.0.0.1:8000/apps/web/demo.html');
const out = opt('out', 'desktop-nightly.json');
const minFrames = Number(opt('min-frames', '30'));
const timeoutMs = Number(opt('timeout-ms', '60000'));

const browser = await puppeteer.launch(launchOptions('webgl2'));
try {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForFunction(
    (n) => window.__candelaFrame >= n,
    { timeout: timeoutMs },
    minFrames,
  );
  const candela = await page.evaluate(() => window.__candela);
  await page.screenshot({ path: 'desktop-nightly.png' });
  const record = { url, minFrames, ...candela, ok: false, failures: [] };
  if (!candela || candela.frame < minFrames)
    record.failures.push(`frames=${candela?.frame} < min ${minFrames}`);
  if (!candela || !(candela.fps > 0)) record.failures.push(`fps=${candela?.fps} not >0`);
  if (!candela || !(candela.drawCalls === 4))
    record.failures.push(`drawCalls=${candela?.drawCalls} != 4`);
  if (!candela || !(candela.triangles === 3952))
    record.failures.push(`triangles=${candela?.triangles} != 3952`);
  if (!candela || candela.ok !== true)
    record.failures.push(`ok=${candela?.ok} != true (error=${candela?.error ?? 'none'})`);
  record.ok = record.failures.length === 0;
  writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
  console.log(JSON.stringify(record));
  process.exit(record.ok ? 0 : 1);
} finally {
  await browser.close();
}
