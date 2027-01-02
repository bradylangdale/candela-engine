#!/usr/bin/env node
// #442 leg 4: intrados/arch-wall crop pixel delta for the runtime
// cluster DAG error cap. The crack check (#388) gates the whole
// frame at ratio < 0.02 (threshold 16) and proves no holes; it does
// not isolate the arch-wall edge where the capped simplify actually
// moves pixels. This check captures the default hall camera OFF,
// ON, then OFF again (negative control), and measures the maximum
// channel delta inside the arch-wall/intrados silhouette band of
// the presented canvas — the only wall-edge region in the default
// view (stone wall plane against the black void). Gate: crop max
// delta > 25/255 on ON vs OFF, control (OFF vs OFF) crop max <= 10,
// whole-frame onVsOff ratio < 0.02, and drawn < source triangles
// from __sponzaClusterCut. Per-level cap numbers come from
// scripts/sponza-dag-cap-check.mjs (same camera), not re-measured
// here.
//   node scripts/sponza-dag-cap-crop-check.mjs [--profile webgl2]
//       [--out sponza-dag-cap-crop-check.json]
//       [--evidence evidence/442-cluster-cap-crop]
//   Exit 0 iff the crop delta, control, whole-frame gate, and cut
//   all hold.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import {
  collectPageErrors, decodePng, launchOptions, opt, serveRepo,
} from './harness.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profile = opt('profile', 'webgl2');
const outPath = opt('out', 'sponza-dag-cap-crop-check.json');
const evidenceDir = resolve(opt('evidence', 'evidence/442-cluster-cap-crop'));
const exe = opt('executable', process.env.CHROME_PATH);
const record = { profile, ok: false, errors: [], crop: null, cut: null };

// Arch-wall/intrados silhouette band, as fractions of the capture:
// x 10%-30%, y 10%-43%. The stone wall plane meets the black void
// along a near-vertical diagonal in this band; simplification moves
// that edge by a few pixels (the 2px error bound in the proof), so
// the delta is isolated here rather than diluted over the frame.
const CROP = { x0: 0.10, x1: 0.30, y0: 0.10, y1: 0.43 };

function cropDelta(a, b) {
  if (a.w !== b.w || a.h !== b.h) throw new Error(`PNG size mismatch ${a.w}x${a.h} vs ${b.w}x${b.h}`);
  const x0 = Math.floor(a.w * CROP.x0), x1 = Math.floor(a.w * CROP.x1);
  const y0 = Math.floor(a.h * CROP.y0), y1 = Math.floor(a.h * CROP.y1);
  let max = 0, over25 = 0, count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * a.w + x) * 4;
      const d = Math.max(
        Math.abs(a.px[i] - b.px[i]),
        Math.abs(a.px[i + 1] - b.px[i + 1]),
        Math.abs(a.px[i + 2] - b.px[i + 2]),
      );
      count++;
      if (d > 25) over25++;
      if (d > max) max = d;
    }
  }
  return { rect: { x0, x1, y0, y1 }, pixels: count, maxDelta: max, over25Count: over25 };
}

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
// Same 600s combined wait / 660s protocolTimeout as the crack
// check: the two globals publish concurrently on a busy main
// thread, and puppeteer's 180s CDP default kills polling evaluates
// before the stated budgets exist.
const browser = await puppeteer.launch({
  ...launchOptions(profile, exe),
  protocolTimeout: 660000,
});
try {
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  const api = profile.startsWith('webgpu') ? 'webgpu' : 'webgl2';
  await page.goto(`${server.base}/apps/web/sponza-demo.html?api=${api}`, {
    waitUntil: 'domcontentloaded', timeout: 30000,
  });
  await page.waitForFunction(
    () => window.__sponzaClusterCut != null && window.__sponzaReport != null,
    { timeout: 600000 },
  ).catch(async (e) => {
    const missing = await page.evaluate(() => [
      ...(window.__sponzaClusterCut == null ? ['__sponzaClusterCut'] : []),
      ...(window.__sponzaReport == null ? ['__sponzaReport'] : []),
    ]).catch(() => ['unknown (page evaluate failed)']);
    throw new Error(`wait ${missing.join(' + ')}: ${e?.message ?? e}`);
  });
  record.cut = await page.evaluate(() => window.__sponzaClusterCut ?? null);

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

  await setToggle(false);
  const off1 = await capture('cap-crop-off');
  await setToggle(true);
  const on = await capture('cap-crop-on');
  await setToggle(false);
  const off2 = await capture('cap-crop-off-2');

  const onVsOff = cropDelta(on.img, off1.img);
  const control = cropDelta(off2.img, off1.img);
  const wholeFrameOnVsOff = diffRatio(on.img, off1.img);
  record.crop = {
    onVsOff, control, wholeFrameOnVsOff,
    files: { off: off1.file, on: on.file, offControl: off2.file },
  };
  record.errors.push(...errors);
  record.ok = errors.length === 0 &&
    onVsOff.maxDelta > 25 && onVsOff.over25Count >= 1 &&
    control.maxDelta <= 10 &&
    wholeFrameOnVsOff < 0.02 &&
    record.cut?.drawnTriangles > 0 &&
    record.cut?.sourceTriangles > record.cut.drawnTriangles;
} catch (e) {
  record.errors.push(String(e?.message ?? e));
} finally {
  await browser.close();
  server.close();
}
mkdirSync(dirname(resolve(outPath)), { recursive: true });
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(`sponza-dag-cap-crop-check: ${record.ok ? 'PASS' : 'FAIL'} — ` +
  JSON.stringify({ crop: record.crop, cut: record.cut, errors: record.errors }));
process.exit(record.ok ? 0 : 1);
