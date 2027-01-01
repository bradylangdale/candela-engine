#!/usr/bin/env node
// SSGI Cornell scene leg (#397, #315 acceptance 2): serves
// ssgi-cornell-demo.html exactly as the docs build lays it out
// (plain static: demo page + engine.js sibling, no rewrites) and
// asserts the same moving-source + camera-turn fade sequence on
// the real Cornell geometry: raycast depth/normals (hit pixels
// > 0), bounce centroid tracking the emissive panel as it slides
// left → centre → right in geometry and feedback, off-screen
// camera-turn frame returning exactly to the probe/direct term,
// prevComposite fade between off and last-on, and temporal
// convergence. Screenshot sequence (on/off PNGs) is captured to
// --shots (not committed) and the two shots must differ.
//   node scripts/ssgi-cornell-check.mjs [--out ssgi-cornell-check.json] [--shots evidence/ssgi-cornell]
import { mkdirSync, writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'ssgi-cornell-check.json');
const shotsDir = opt('shots', 'evidence/ssgi-cornell');
const served = await serveRepo();
const base = served.base;

const record = { url: `${base}/apps/web/ssgi-cornell-demo.html?sample=1`,
  ok: false, failures: [], legs: {} };
const fail = (msg) => record.failures.push(msg);

const browser = await puppeteer.launch(launchOptions('webgl2'));
try {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  await page.goto(record.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(
    () => window.__ssgiCornellReport !== undefined, { timeout: 30000, polling: 100 });

  const report = await page.evaluate(() => window.__ssgiCornellReport);
  record.legs.report = report;
  if (!report.ok) fail(`demo report not ok: ${JSON.stringify(report)}`);
  if (report.scene !== 'cornell') fail(`scene=${report.scene} — not the Cornell leg`);
  if (!(report.raycastHitPixels > 0))
    fail(`raycastHitPixels=${report.raycastHitPixels} — no Cornell geometry hit`);
  if (!(report.hits > 0)) fail(`hits=${report.hits} — no march hit`);
  if (!(report.deltaMean > 0)) fail(`deltaMean=${report.deltaMean} — SSGI contributes nothing`);
  if (!(report.deltaMax > 0)) fail(`deltaMax=${report.deltaMax}`);
  if (report.offDeltaMean !== 0) fail(`offDeltaMean=${report.offDeltaMean} — SSGI off must be the direct term`);
  if (!(report.onMeanR > report.offMeanR + 0.01))
    fail(`meanR on=${report.onMeanR} off=${report.offMeanR} — no visible bounce`);
  if (report.borderConfidence !== 0) fail(`borderConfidence=${report.borderConfidence}`);
  if (report.centreConfidence !== 1) fail(`centreConfidence=${report.centreConfidence}`);
  if (!report.probeBaseOk) fail(`probeBaseOk=false probeMaxDiff=${report.probeMaxDiff} — probe term not returned exactly`);
  if (!Number.isFinite(report.computeMs) || report.computeMs < 0)
    fail(`computeMs=${report.computeMs} — half-res compute not timed`);
  if (typeof report.hardware !== 'string' || !report.hardware.length)
    fail(`hardware=${report.hardware} — perf hardware not named`);
  if (!Array.isArray(report.sequence) || report.sequence.length < 3)
    fail(`sequence=${JSON.stringify(report.sequence)} — moving-source leg missing`);
  else {
    const seq = report.sequence;
    if (!seq.every((f) => f.deltaMean > 0 && f.hits > 0 && f.finite))
      fail(`sequence frame not bouncing: ${JSON.stringify(seq)}`);
    if (!seq.every((f, i) => i === 0 || f.centroidX > seq[i - 1].centroidX + 4))
      fail(`bounce centroid does not track moving source: ${JSON.stringify(seq.map((f) => f.centroidX))}`);
    if (!seq.every((f, i) => i === 0 || f.emissiveDx > seq[i - 1].emissiveDx))
      fail(`emissive box did not slide: ${JSON.stringify(seq.map((f) => f.emissiveDx))}`);
  }
  if (!report.movingOk) fail('movingOk=false — moving-source/off-frame leg failed');
  if (report.offFrame?.deltaMean !== 0 || report.offFrame?.meanR !== report.offMeanR)
    fail(`offFrame=${JSON.stringify(report.offFrame)} — camera-turn off-frame not exactly the direct term`);
  if (!report.fadeOk) fail(`fadeOk=false cameraTurn=${JSON.stringify(report.cameraTurn)} — camera-turn fade failed`);
  if (!report.temporalOk) fail(`temporalOk=false temporal=${JSON.stringify(report.temporal)} — N-frame ghosting leg failed`);
  if (!report.temporal || report.temporal.frames < 4 || !report.temporal.allFinite)
    fail(`temporal=${JSON.stringify(report.temporal)} — need >=4 finite frames`);

  // Screenshot sequence: on-frame shot, toggle off, off-frame shot.
  // The two PNGs must differ (before/after pixels, not committed).
  mkdirSync(shotsDir, { recursive: true });
  const onShot = Buffer.from(await page.screenshot());
  writeFileSync(`${shotsDir}/on.png`, onShot);
  const toggled = await page.evaluate(() => window.__ssgiCornellToggle());
  record.legs.toggle = toggled;
  const offShot = Buffer.from(await page.screenshot());
  writeFileSync(`${shotsDir}/off.png`, offShot);
  if (onShot.equals(offShot)) fail('screenshot sequence: on/off PNGs identical — toggle changed no pixels');
  record.legs.shots = { dir: shotsDir, onBytes: onShot.length, offBytes: offShot.length };
  if (toggled.ssgiOn !== false) fail(`toggle did not turn SSGI off: ${JSON.stringify(toggled)}`);
  if (toggled.onDeltaMean !== report.deltaMean || toggled.offDeltaMean !== 0)
    fail(`toggle delta mismatch: ${JSON.stringify(toggled)}`);
  const status = await page.evaluate(() => document.getElementById('status').textContent);
  if (!status.includes('SSGI off')) fail(`status after toggle: ${status}`);
  if (pageErrors.length) fail(`page errors: ${pageErrors.join(' | ')}`);
} catch (e) {
  fail(String(e?.message ?? e));
} finally {
  await browser.close();
  await served.close();
}

record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(`ssgi-cornell-check: ${record.ok ? 'ok' : 'FAILED'} (${record.failures.join('; ')})`);
if (!record.ok) process.exit(1);
