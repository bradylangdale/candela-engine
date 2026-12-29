#!/usr/bin/env node
// #261: alpha-test proof. Serves apps/web/alpha-demo.html through
// scripts/harness.mjs and asserts MASK (cutoff 0.5) draws ~half the
// bright pixels of OPAQUE on the same alpha-ramp quad, the
// 0.25/0.5/0.75 cutoff sweep is monotonic, a from-behind render is
// culled unless doubleSided, and a MASK caster casts a cutout shadow
// in the CSM depth pass (floor under the discarded half stays lit,
// under the kept half is shadowed; OPAQUE shadows both), on both
// lanes:
//   node scripts/alpha-check.mjs [--profile webgl2|webgpu-vulkan] [--out alpha-check.json]
import { writeFileSync } from "node:fs";
import puppeteer from "puppeteer-core";
import {
  collectPageErrors,
  launchOptions,
  opt,
  serveRepo,
  waitForFrames,
} from "./harness.mjs";

const profile = opt("profile", "webgl2");
const outPath = opt("out", "alpha-check.json");
const exe = opt("executable", process.env.CHROME_PATH);
const record = { profile, ok: false, lanes: [], errors: [] };

const server = await serveRepo();
const base = server.base;
const browser = await puppeteer.launch(launchOptions(profile, exe));
try {
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`${base}/apps/web/alpha-demo.html`, {
    waitUntil: "domcontentloaded",
    timeout: 30000,
  });
  await waitForFrames(page, 3, 30000);
  await page.waitForFunction(() => window.__alphaReport != null, { timeout: 90000 });
  const report = await page.evaluate(() => window.__alphaReport ?? null);
  record.report = report;
  record.errors.push(...errors);
  record.ok = report?.ok === true && report.lane !== "none" && errors.length === 0;
  record.lanes.push({ profile, lane: report?.lane ?? null, ok: record.ok });
} catch (e) {
  record.errors.push(String(e?.message ?? e));
} finally {
  await browser.close();
  server.close();
}
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(
  `alpha-check (${profile}): ${record.ok ? "PASS" : "FAIL"} — ` +
    JSON.stringify(record.report ?? {}),
);
process.exit(record.ok ? 0 : 1);
