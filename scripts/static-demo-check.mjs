#!/usr/bin/env node
// Static demo gate (#190, hardened #244 S7): build the docs site, serve
// the built output as plain static files (GitHub Pages semantics —
// exact file only, no extensionless or directory-index resolution
// beyond an explicit trailing-slash index.html), and load every demo
// under demos/ in a headless WebGL2/SwiftShader browser. Asserts each
// demo leaves "running…", reports a POSITIVE contract — __candela.ok ===
// true, or a *_JSON / READY report whose parsed payload does not say
// ok:false — and makes no local request that 404s or fails: the class
// of breakage that silently killed demos/smoke (#46, missing shared.js)
// and demos/m3 (#187, extensionless Rapier imports) while every
// repo-tree check stayed green.
//
// S7 hardening vs the original gate (all were silent-pass holes):
//  - an .html under demos/ WITHOUT the `<pre id="out">running` marker
//    is now a failure ("undiscovered demo"), not silently excluded;
//  - any `__candela*` sibling key no longer counts as terminal state —
//    terminal is __candela ok/frame or a *_JSON/READY line;
//  - absent __candela.ok no longer passes when __candela exists: a demo
//    publishing __candela must publish ok === true (or a positive
//    *_JSON/READY report);
//  - a *_JSON payload with "ok": false fails (e.g. m5 prints M5_JSON
//    on its FAILED path too).
//   python3 scripts/build-docs.py --out _site
//   node scripts/static-demo-check.mjs --site _site [--out static-demo-check.json]
// No repo dependency: puppeteer-core + preinstalled Chrome (CHROME_PATH).
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchOptions } from './harness.mjs';

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.gltf': 'application/json', '.bin': 'application/octet-stream', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg' };

// Parse `NAME_JSON: {...}` / `NAME_JSON {...}` report lines from #out.
// Returns [{ name, payload }] with payload null when unparseable.
export function parseJsonReports(out) {
  const reports = [];
  for (const match of (out || '').matchAll(/([A-Z][A-Z0-9_]*)_JSON:?\s*(\{[^\n]*\})/g)) {
    let payload = null;
    try { payload = JSON.parse(match[2]); } catch { /* keep null */ }
    reports.push({ name: `${match[1]}_JSON`, payload });
  }
  return reports;
}

// Pure verdict (#244 S7): failures for one demo's observed state.
// state: { initError, hasCandela, ok (true|false|null), out,
//          pageErrors: [], badRequests: [] }
export function verdictFor(state) {
  const failures = [];
  if (state.initError) failures.push(`__candelaInitError: ${state.initError}`);
  if (state.ok === false) failures.push('__candela.ok is false');
  for (const e of state.pageErrors || []) failures.push(`pageerror: ${e}`);
  if (state.badRequests?.length) {
    failures.push(`local request failures: ${state.badRequests.join(' | ')}`);
  }
  const reports = parseJsonReports(state.out);
  const failedReport = reports.find((r) => r.payload && r.payload.ok === false);
  if (failedReport) failures.push(`${failedReport.name} reports ok:false`);
  const positiveReport = reports.some((r) => !(r.payload && r.payload.ok === false)) ||
    /(^|\n)READY\b/.test(state.out || '');
  if (state.ok !== true && !positiveReport) {
    failures.push(state.hasCandela
      ? '__candela published without ok === true and no positive *_JSON/READY report'
      : 'no __candela.ok === true contract and no positive *_JSON/READY report in #out');
  }
  return failures;
}

// Built pages under demos/ that are not demos, rel path -> reason.
// Explicit and reviewed, like demo-engine-gate's EXEMPT (#244 S1/S7).
export const NON_DEMO_PAGES = {
  'index.html': 'Starlight demos listing page, not a demo',
};

// Pure discovery classification over built-site demo paths: every .html
// is either checked (has the running marker), an explicit non-demo
// page, or undiscovered (failure — was silently excluded).
export function classifyDemoHtml(rel, text) {
  if (rel in NON_DEMO_PAGES) return 'non-demo';
  return text.includes('<pre id="out">running') ? 'checked' : 'undiscovered';
}

async function main() {
  const opt = (name, dflt) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
  };
  const site = resolve(opt('site', '_site'));
  const out = opt('out', 'static-demo-check.json');
  if (!existsSync(join(site, 'demos'))) {
    console.error(`static-demo-check: no demos/ under ${site} — run scripts/build-docs.py --out ${site} first`);
    process.exit(2);
  }
  const demos = [];
  const undiscovered = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (entry.endsWith('.html')) {
        const rel = p.slice(join(site, 'demos').length + 1).replaceAll('\\', '/');
        const kind = classifyDemoHtml(rel, readFileSync(p, 'utf8'));
        if (kind === 'checked') demos.push(p);
        else if (kind === 'non-demo') { /* explicit NON_DEMO_PAGES */ }
        else undiscovered.push(rel);
      }
    }
  };
  walk(join(site, 'demos'));
  demos.sort();
  undiscovered.sort();

  // Strict static server: exact file, or index.html for a trailing-slash
  // directory URL (Pages behaviour). No extensionless resolution.
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
    let file = join(site, urlPath);
    if (urlPath.endsWith('/')) file = join(file, 'index.html');
    if (!file.startsWith(site) || !existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': MIME['.' + file.split('.').pop()] || 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function checkDemo(browser, path) {
    const rel = path.slice(join(site, 'demos').length + 1).replaceAll('\\', '/');
    const entry = { demo: `demos/${rel}`, ok: false, failures: [], out: null, candelaKeys: [] };
    const page = await browser.newPage();
    const pageErrors = [];
    const badRequests = [];
    // Any local request is gate-fatal except the known data fallbacks:
    // demos fetch .gltf/.bin by design (smoke tries
    // ../../packages/.../suzanne.gltf, then the sibling copy), and the
    // browser's favicon probe is not a demo asset. Extensionless URLs
    // count too — the #187 class was an extensionless ./exports 404
    // that an extension-only check never recorded.
    const isFatalRequest = (u) => {
      const pathOnly = u.split(/[?#]/)[0];
      return !/\.(gltf|bin)$/.test(pathOnly) && !pathOnly.endsWith('favicon.ico');
    };
    page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
    page.on('requestfailed', (r) => {
      if (r.url().startsWith(base) && isFatalRequest(r.url())) badRequests.push(`${r.url()} (${r.failure()?.errorText || 'failed'})`);
    });
    page.on('response', (r) => {
      if (r.url().startsWith(base) && r.status() >= 400 && isFatalRequest(r.url())) badRequests.push(`${r.url()} HTTP ${r.status()}`);
    });
    // Pyodide demos fetch the interpreter from CDN; they were never
    // actually waited on before S7 (__candelaPwa satisfied the old
    // terminal check instantly), so give them the long budget.
    const timeout = /pyodide|m4\/|m5\//.test(rel) ? 120000 : 60000;
    const observe = async () => {
      const state = await page.evaluate(() => ({
        out: document.querySelector('#out')?.textContent || '',
        candelaKeys: Object.keys(window).filter((k) => k.startsWith('__candela')),
        initError: window.__candelaInitError ?? null,
        hasCandela: '__candela' in window,
        ok: window.__candela && typeof window.__candela.ok === 'boolean' ? window.__candela.ok : null,
      })).catch(() => ({ out: '', candelaKeys: [], initError: null, hasCandela: false, ok: null }));
      entry.out = state.out.slice(0, 300);
      entry.candelaKeys = state.candelaKeys;
      return { ...state, pageErrors, badRequests };
    };
    try {
      await page.goto(`${base}/demos/${rel}`, { waitUntil: 'domcontentloaded', timeout });
      await page.waitForFunction(() => {
        const o = document.querySelector('#out');
        // Terminal state, not first append: demos log() incrementally,
        // then publish window.__candela and/or a *_JSON / READY line.
        // __candelaInitError is NOT terminal (the build-docs error
        // handler sets it precisely when a demo dies on load), and
        // (#244 S7) an arbitrary __candela* sibling key is not terminal
        // either — only __candela itself (ok/frame) or a report line.
        if (window.__candelaInitError) return false;
        const L = window.__candela;
        if (L && (L.ok === true || L.frame >= 1)) return true;
        return !!(o && /_JSON|READY/.test(o.textContent));
      }, { timeout }, 0);
      entry.failures = verdictFor(await observe());
    } catch (e) {
      entry.failures = [`exception: ${e.message}`, ...verdictFor(await observe())];
    }
    await page.close();
    entry.ok = entry.failures.length === 0;
    return entry;
  }

  const { default: puppeteer } = await import('puppeteer-core');
  const browser = await puppeteer.launch(launchOptions('webgl2'));
  const results = [];
  for (const rel of undiscovered) {
    const entry = {
      demo: `demos/${rel}`, ok: false, out: null, candelaKeys: [],
      failures: ['undiscovered demo: .html under demos/ without <pre id="out">running marker — add the marker/contract or remove it from the built site (#244 S7)'],
    };
    results.push(entry);
    console.log(`FAIL ${entry.demo} — ${entry.failures[0]}`);
  }
  for (const path of demos) {
    const r = await checkDemo(browser, path);
    results.push(r);
    console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.demo}${r.failures.length ? ' — ' + r.failures.join('; ') : ''}`);
  }
  await browser.close();
  server.close();
  const record = { when: new Date().toISOString(), site, demos: results, ok: results.length > 0 && results.every((r) => r.ok) };
  writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
  console.log(`static-demo-check: ${results.filter((r) => r.ok).length}/${results.length} demos ok`);
  process.exit(record.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
