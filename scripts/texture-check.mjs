#!/usr/bin/env node
// #260: textured submission proof. Serves apps/web/texture-demo.html
// through scripts/harness.mjs (serveRepo / opt / collectPageErrors)
// and asserts the checker baseColor reads differently on opposite
// squares plus a spread of presented colours, on both lanes:
//   node scripts/texture-check.mjs [--profile webgl2|webgpu-vulkan] [--out texture-check.json]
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
const outPath = opt("out", "texture-check.json");
const exe = opt("executable", process.env.CHROME_PATH);
const record = { profile, ok: false, lanes: [], errors: [] };

const server = await serveRepo();
const base = server.base;
const browser = await puppeteer.launch(launchOptions(profile, exe));
try {
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`${base}/apps/web/texture-demo.html`, {
    waitUntil: "domcontentloaded",
    timeout: 30000,
  });
  await waitForFrames(page, 3, 30000);
  // WebGPU adapter enumeration can retry for up to 60s in the engine;
  // poll for the demo's report instead of reading it immediately.
  await page.waitForFunction(() => window.__textureReport != null, { timeout: 90000 });
  const report = await page.evaluate(() => window.__textureReport ?? null);
  record.report = report;
  record.errors.push(...errors);
  const ok =
    report?.ok === true &&
    report.lane !== "none" &&
    errors.length === 0;
  record.ok = ok;
  record.lanes.push({ profile, lane: report?.lane ?? null, ok });
} catch (e) {
  record.errors.push(String(e?.message ?? e));
} finally {
  await browser.close();
  server.close();
}
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(
  `texture-check (${profile}): ${record.ok ? "PASS" : "FAIL"} — ` +
    JSON.stringify(record.report ?? {}),
);
process.exit(record.ok ? 0 : 1);
