#!/usr/bin/env node
// Landing gate (#267): serve the built docs site as plain static
// files and prove the homepage live embeds actually run — hero
// Cornell GI (toggle flips GI state), editable Python through the
// real Pyodide bridge (edit + Run changes the scene), TypeScript
// tumbling-box physics (falls, rotates, settles), and the atrium GI
// toggle. Also audits fonts (JetBrains Mono everywhere except the
// CANDELA wordmark), true-black background, and no italics.
//   python3 scripts/build-docs.py --out _site
//   node scripts/landing-check.mjs --site _site [--screenshot landing.png]
// No repo dependency: puppeteer-core + preinstalled Chrome (CHROME_PATH).
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchOptions } from './harness.mjs';

const opt = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const site = resolve(opt('site', '_site'));
const screenshot = opt('screenshot', null);
const out = opt('out', 'landing-check.json');

if (!existsSync(join(site, 'index.html'))) {
  console.error(
    `landing-check: no index.html under ${site} — run scripts/build-docs.py --out ${site} first`);
  process.exit(2);
}

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm',
  '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};
// GitHub Pages serves the site under the repo base path; mimic that
// by stripping the first path segment when it is not a real file.
const server = createServer((req, res) => {
  let urlPath = decodeURIComponent(
    new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  if (!existsSync(join(site, urlPath)) && urlPath.includes('/')) {
    urlPath = urlPath.slice(urlPath.indexOf('/') + 1);
  }
  let file = join(site, urlPath);
  if (urlPath === '' || urlPath.endsWith('/')) file = join(file, 'index.html');
  if (!file.startsWith(site) || !existsSync(file) ||
      statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME['.' + file.split('.').pop()] ||
      'application/octet-stream',
  });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(`${name}${detail ? ': ' + detail : ''}`);
};

const { default: puppeteer } = await import('puppeteer-core');
const browser = await puppeteer.launch(launchOptions('webgl2', null, '1280,900'));
const page = await browser.newPage();
const pageErrors = [];
const badRequests = [];
page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
page.on('response', (r) => {
  if (r.url().startsWith(base) && r.status() >= 400 &&
      !r.url().endsWith('favicon.ico')) {
    badRequests.push(`${r.url()} HTTP ${r.status()}`);
  }
});

try {
  await page.goto(`${base}/lumen-engine/`, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Hero Cornell GI live + toggle (scroll in: embeds pause offscreen).
  await page.evaluate(() => {
    document.querySelector('[data-candela-hero]')
      .scrollIntoView({ block: 'center' });
  });
  await page.waitForFunction(
    () => window.__candelaLanding?.hero?.ok && window.__candelaLanding.hero.frame > 5,
    { timeout: 60000 });
  const hero = await page.evaluate(() => window.__candelaLanding.hero);
  check('hero GI live', hero.ok && hero.probeCount > 0,
    `${hero.probeCount} probes, lane ${hero.lane}`);
  await page.click('[data-candela-hero] [data-gi-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.hero?.giOn === false, { timeout: 10000 });
  check('hero GI toggle off', true);
  await page.click('[data-candela-hero] [data-gi-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.hero?.giOn === true, { timeout: 10000 });
  check('hero GI toggle on', true);

  if (screenshot) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise((r) => setTimeout(r, 800));
    await page.screenshot({ path: screenshot });
    console.log(`screenshot -> ${screenshot}`);
  }

  // Font / brand audit.
  const audit = await page.evaluate(() => {
    const wordmark = document.querySelector('.candela-wordmark');
    const bodyStyle = getComputedStyle(document.body);
    const fonts = new Set();
    let italics = 0;
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (el.textContent?.trim()) fonts.add(cs.fontFamily);
      if (cs.fontStyle === 'italic') italics++;
    }
    return {
      wordmarkFont: wordmark ? getComputedStyle(wordmark).fontFamily : null,
      wordmarkText: wordmark?.textContent?.trim() ?? null,
      bodyBg: bodyStyle.backgroundColor,
      bodyFont: bodyStyle.fontFamily,
      fonts: [...fonts],
      italics,
      title: document.title,
    };
  });
  check('title is Candela', /Candela/.test(audit.title), audit.title);
  check('wordmark condensed caps',
    audit.wordmarkText === 'CANDELA' && /Bebas Neue/.test(audit.wordmarkFont),
    `${audit.wordmarkText} / ${audit.wordmarkFont}`);
  check('body JetBrains Mono', /JetBrains Mono/.test(audit.bodyFont), audit.bodyFont);
  const nonMono = audit.fonts.filter(
    (f) => !/JetBrains Mono/.test(f) && !/Bebas Neue/.test(f));
  check('JetBrains Mono everywhere else', nonMono.length === 0,
    nonMono.join(' | '));
  check('true black background', audit.bodyBg === 'rgb(0, 0, 0)', audit.bodyBg);
  check('no italics', audit.italics === 0, `${audit.italics} italic elements`);

  // Python first: scroll into view, wait for Pyodide auto-run, then
  // edit + Run and prove the scene responds (body count changes).
  await page.evaluate(() => {
    document.querySelector('[data-candela-python]')
      .scrollIntoView({ block: 'center' });
  });
  await page.waitForFunction(
    () => window.__candelaLanding?.python?.runCount >= 1 &&
      window.__candelaLanding.python.boxCount >= 1,
    { timeout: 120000 });
  const pyBefore = await page.evaluate(() => window.__candelaLanding.python);
  check('python auto-run live', pyBefore.ok && pyBefore.bodyCount >= 3,
    `${pyBefore.bodyCount} bodies, loadMs ${pyBefore.loadMs}`);
  await page.evaluate(() => {
    const el = document.querySelector('#candela-python-script');
    el.value += '\ncandela.physics.add_body("box", [0.8, 0.8, 0.8], ' +
      'position=(-1.8, 3.2, 0.0), euler_deg=(10.0, 20.0, 0.0))\n' +
      'print("landing-check extra box")\n';
  });
  await page.click('[data-candela-python] [data-run]');
  await page.waitForFunction(
    (before) => window.__candelaLanding?.python?.runCount > before &&
      window.__candelaLanding.python.bodyCount >= 4,
    { timeout: 60000 }, pyBefore.runCount);
  const pyAfter = await page.evaluate(() => ({
    state: window.__candelaLanding.python,
    output: document.querySelector('[data-candela-python] [data-output]')
      .textContent,
  }));
  check('python edit + Run responds',
    pyAfter.state.ok && pyAfter.output.includes('landing-check extra box'),
    `${pyAfter.state.bodyCount} bodies after edit`);

  // TypeScript tumbling box: falls, rotates, settles.
  await page.evaluate(() => {
    document.querySelector('[data-candela-typescript]')
      .scrollIntoView({ block: 'center' });
  });
  await page.waitForFunction(
    () => window.__candelaLanding?.typescript?.proof?.settled,
    { timeout: 60000 });
  const ts = await page.evaluate(() => window.__candelaLanding.typescript);
  check('typescript box tumbles and settles',
    ts.ok && ts.proof.fell && ts.proof.rotated && ts.proof.settled,
    `state ${ts.mainState}, lane ${ts.lane}`);

  // Atrium GI toggle.
  await page.evaluate(() => {
    document.querySelector('[data-candela-atrium]')
      .scrollIntoView({ block: 'center' });
  });
  await page.waitForFunction(
    () => window.__candelaLanding?.atrium?.ok &&
      window.__candelaLanding.atrium.frame > 5,
    { timeout: 60000 });
  const atrium = await page.evaluate(() => window.__candelaLanding.atrium);
  check('atrium GI live', atrium.ok && atrium.probeCount > 0,
    `${atrium.probeCount} probes, ${atrium.boxCount} boxes`);
  await page.click('[data-candela-atrium] [data-gi-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.atrium?.giOn === false, { timeout: 10000 });
  check('atrium GI toggle off', true);
  await page.click('[data-candela-atrium] [data-gi-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.atrium?.giOn === true, { timeout: 10000 });
  check('atrium GI toggle on', true);

  // Order: Python section before TypeScript section.
  const order = await page.evaluate(() => {
    const py = document.querySelector('[data-candela-python]');
    const tsEl = document.querySelector('[data-candela-typescript]');
    return !!(py.compareDocumentPosition(tsEl) &
      Node.DOCUMENT_POSITION_FOLLOWING);
  });
  check('python example before typescript', order);
} catch (e) {
  check('landing-check completed', false, e.message);
}

check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
check('no local 404s', badRequests.length === 0, badRequests.join(' | '));

await browser.close();
server.close();
const record = {
  when: new Date().toISOString(), site, ok: failures.length === 0, failures,
};
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(
  `landing-check: ${record.ok ? 'ok' : failures.length + ' failure(s)'}`);
process.exit(record.ok ? 0 : 1);
