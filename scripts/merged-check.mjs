#!/usr/bin/env node
// #262: merged shading proof. Serves apps/web/merged-demo.html and
// asserts the 8-cell toggle matrix (GI x shadow/key x albedo) on
// both lanes:
//   node scripts/merged-check.mjs [--profile webgl2|webgpu-vulkan] [--out merged-check.json]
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
const outPath = opt("out", "merged-check.json");
const exe = opt("executable", process.env.CHROME_PATH);
const record = { profile, ok: false, lanes: [], errors: [] };

const server = await serveRepo();
const base = server.base;
const browser = await puppeteer.launch(launchOptions(profile, exe));
try {
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`${base}/apps/web/merged-demo.html?api=${profile === "webgpu-vulkan" ? "webgpu" : "webgl2"}`, {
    waitUntil: "domcontentloaded",
    timeout: 30000,
  });
  await page.waitForFunction(() => window.__mergedReport != null, { timeout: 120000 });
  const report = await page.evaluate(() => window.__mergedReport ?? null);
  record.report = report;
  record.errors.push(...errors);
  const legs = report?.legs ?? {};
  const cellCount = Object.keys(report?.cells ?? {}).length;
  record.ok = report?.ok === true && report.lane !== "none" && errors.length === 0
    && cellCount === 8 && (legs.giDelta ?? 0) > 8 && (legs.shadowDelta ?? 0) > 30
    && (legs.albedoDelta ?? 0) > 10
    && (report.pureWhitePct ?? 100) < 5
    && (report.moveLeg?.giMoveDelta ?? -999) > 8
    && (report.moveLeg?.shadowMoveDelta ?? -999) > 15
    && (report.scaleLeg?.drawCalls ?? 0) >= 64;
  record.lanes.push({ profile, lane: report?.lane ?? null, ok: record.ok });
} catch (e) {
  record.errors.push(String(e?.message ?? e));
} finally {
  await browser.close();
  server.close();
}
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(
  `merged-check (${profile}): ${record.ok ? "PASS" : "FAIL"} — ` +
    JSON.stringify(record.report?.legs ?? record.errors),
);
process.exit(record.ok ? 0 : 1);
