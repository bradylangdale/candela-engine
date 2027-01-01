#!/usr/bin/env node
// #388 acceptance item 3: no cracks/holes at LOD transitions.
// Captures the presented canvas toggle OFF then ON at the default hall
// camera, then again at the doorway camera (camera move, fixed cut —
// orbiting does not re-cut yet), and pixel-diffs ON vs OFF per view.
// A hole in the cut shows as a clear-colour pixel inside the scene
// silhouette; an OFF↔OFF round-trip control bounds animation noise
// (crates/GI settle) so the ON-vs-OFF diff is attributable to the cut.
//   node scripts/sponza-cluster-crack-check.mjs [--out crack.json]
//       [--evidence evidence/sponza-cluster-crack]
//   Exit 0 iff both views diff below the gate and the control holds.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import {
  collectPageErrors, decodePng, launchOptions, opt, serveRepo, waitForFrames,
} from './harness.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outPath = opt('out', 'sponza-cluster-crack.json');
const evidenceDir = resolve(opt('evidence', 'evidence/sponza-cluster-crack'));
const exe = opt('executable', process.env.CHROME_PATH);
const record = { profile: 'webgl2', ok: false, errors: [], views: {} };

function diffRatio(a, b, threshold = 16) {
  if (a.w !== b.w || a.h !== b.h) throw new Error(`PNG size mismatch ${a.w}x${a.h} vs ${b.w}x${b.h}`);
  let changed = 0;
  for (let i = 0; i < a.px.length; i += 4) {
    if (Math.abs(a.px[i] - b.px[i]) > threshold ||
        Math.abs(a.px[i + 1] - b.px[i + 1]) > threshold ||
        Math.abs(a.px[i + 2] - b.px[i + 2]) > threshold) changed++;
  }
  return changed / (a.w * a.h);
}

const server = await serveRepo();
const browser = await puppeteer.launch(launchOptions('webgl2', exe));
try {
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`${server.base}/apps/web/sponza-demo.html?api=webgl2`, {
    waitUntil: 'domcontentloaded', timeout: 30000,
  });
  // CI (Chrome 159 / SwiftShader) cold-start exceeds 180s on this head
  // (f6f5442: report not published within 180000ms, same cold-start as
  // the sponza-check 180s→300s bump in b56d77f). 300s gives the runner
  // headroom without changing any assertion.
  await page.waitForFunction(
    () => window.__sponzaReport != null && window.__sponzaClusterCut != null,
    { timeout: 300000 },
  );
  record.cut = await page.evaluate(() => window.__sponzaClusterCut ?? null);
  record.report = await page.evaluate(() => window.__sponzaReport ?? null);

  const capture = async (name) => {
    const rect = await page.evaluate(() => {
      const r = document.querySelector('#scene').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    const png = await page.screenshot({ clip: rect });
    mkdirSync(evidenceDir, { recursive: true });
    const file = join(evidenceDir, `${name}.png`);
    writeFileSync(file, png);
    return { file, img: decodePng(Buffer.from(png)) };
  };
  const setToggle = async (on) => {
    await page.evaluate((want) => {
      const el = document.querySelector('#clusterToggle');
      if (el.checked !== want) el.click();
    }, on);
    for (let i = 0; i < 25; i++) {
      const now = await page.evaluate(() => document.querySelector('#clusterToggle').checked);
      if (now === on) break;
      await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
    }
    await page.evaluate(() => new Promise((r) => setTimeout(r, 400)));
  };

  // Default hall view: OFF, ON, OFF again (control).
  await setToggle(false);
  const defOff1 = await capture('default-off');
  await setToggle(true);
  const defOn = await capture('default-on');
  await setToggle(false);
  const defOff2 = await capture('default-off-2');

  // Doorway view (camera move): OFF then ON with the fixed hall cut.
  await page.click('#viewDoor');
  await page.evaluate(() => new Promise((r) => setTimeout(r, 400)));
  await setToggle(false);
  const doorOff = await capture('door-off');
  await setToggle(true);
  const doorOn = await capture('door-on');

  const views = {
    default: {
      onVsOff: diffRatio(defOn.img, defOff1.img),
      offControl: diffRatio(defOff2.img, defOff1.img),
      files: { off: defOff1.file, on: defOn.file, offControl: defOff2.file },
    },
    door: {
      onVsOff: diffRatio(doorOn.img, doorOff.img),
      files: { off: doorOff.file, on: doorOn.file },
    },
  };
  record.views = views;
  record.errors.push(...errors);
  // Gate: ON-vs-OFF below 2% of pixels (simplified geometry moves
  // triangles within the 2px error bound — shading diffs, not holes);
  // OFF control below 0.5% proves the diff is the cut, not animation.
  record.ok = errors.length === 0 && record.cut?.meshes > 0 &&
    views.default.onVsOff < 0.02 && views.door.onVsOff < 0.02 &&
    views.default.offControl < 0.005;
} catch (e) {
  record.errors.push(String(e?.message ?? e));
} finally {
  await browser.close();
  server.close();
}
mkdirSync(dirname(resolve(outPath)), { recursive: true });
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(`sponza-cluster-crack-check: ${record.ok ? 'PASS' : 'FAIL'} — ` +
  JSON.stringify({ views: record.views, cut: record.cut, errors: record.errors }));
process.exit(record.ok ? 0 : 1);
