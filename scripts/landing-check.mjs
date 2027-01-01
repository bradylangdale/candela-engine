#!/usr/bin/env node
// Landing gate (#267): serve the built docs site as plain static
// files and prove the homepage live embeds actually run — hero
// Cornell GI + point-light shadows (toggles flip state; shadow
// toggle changes presented pixels — drawCalls counts main pass
// only, so it cannot see shadow passes), editable Python through the real
// Pyodide bridge (edit + Run, Add box drops a body), TypeScript
// code block + tumbling-box physics (falls, rotates, settles),
// atrium GI/stylized/shadows toggles, and drag-orbit cameras on
// every demo. Also audits the mockup pastel palette (no
// saturated pink), fonts (JetBrains Mono except the CANDELA
// wordmark), true-black background, and no italics.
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
// --only hero,python,...: run just those sections (CI splits the gate
// into parallel legs, #340). Default: every section.
const only = new Set((opt('only', '') || '').split(',')
  .map((s) => s.trim()).filter(Boolean));
const KNOWN_SECTIONS = new Set(
  ['hero', 'audit', 'python', 'typescript', 'atrium', 'order', 'webgpu']);
const unknownOnly = [...only].filter((s) => !KNOWN_SECTIONS.has(s));
if (unknownOnly.length > 0) {
  console.error(
    `landing-check: unknown --only section(s): ${unknownOnly.join(', ')} ` +
    `(known: ${[...KNOWN_SECTIONS].join(',')})`);
  process.exit(2);
}
const runSection = (name) => only.size === 0 || only.has(name);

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

  // Drag-orbit camera helper: real pointer drag on the canvas.
  // Scroll the canvas into view first: toggle clicks (e.g. the hero
  // orbit toggle) scroll the page to the button, leaving the canvas
  // off-viewport (center y < 0) so the drag lands off-screen.
  const dragCanvas = async (selector) => {
    await page.evaluate((sel) => {
      document.querySelector(sel)?.scrollIntoView(
        { block: 'center', behavior: 'instant' });
    }, selector);
    await new Promise((r) => setTimeout(r, 300));
    const box = await (await page.$(selector)).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 120,
      box.y + box.height / 2 + 40, { steps: 8 });
    await page.mouse.up();
    await new Promise((r) => setTimeout(r, 400));
  };

  if (runSection('hero')) {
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
  check('hero shadows on by default', hero.shadowsOn === true);
  check('hero lamp vertical rod to ceiling, fixture does not cast, ' +
    'no ceiling panel',
    hero.lamp?.ceilingPanel === false &&
      hero.lamp?.arm === 'vertical' &&
      hero.lamp?.castShadow === false &&
      hero.lamp?.armLength > 0.1 &&
      hero.lamp?.armTop?.[1] === 3 &&
      Math.abs(hero.lamp.armTop[0] - hero.lightPosition[0]) < 0.01 &&
      Math.abs(hero.lamp.armTop[2] - hero.lightPosition[2]) < 0.01 &&
      // Fixture sized to the bulb, not oversized (Brady).
      hero.lamp?.shadeWidth <= hero.lamp?.bulbSize * 1.5 &&
      hero.lamp?.rimWidth <= hero.lamp?.bulbSize * 1.5,
    `rod ${hero.lamp?.armLength} to ${hero.lamp?.armTop} ` +
      `above light ${hero.lightPosition}, shade ` +
      `${hero.lamp?.shadeWidth} vs bulb ${hero.lamp?.bulbSize}`);
  // Shadow leg is pixel-based: stats.drawCalls counts the main
  // pass only (counts.ts), so shadow passes never move it.
  // Pause the lamp so the only presented change is shadows.
  await page.click('[data-candela-hero] [data-orbit-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.hero?.animate === false,
    { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 600));
  const heroCanvas = await page.$('[data-candela-hero] canvas');
  const shotOn = await heroCanvas.screenshot();
  await page.click('[data-candela-hero] [data-shadow-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.hero?.shadowsOn === false,
    { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 600));
  const shotOff = await heroCanvas.screenshot();
  let shadowPx = -1;
  try {
    const { PNG } = await import('pngjs');
    const a = PNG.sync.read(Buffer.from(shotOn));
    const b = PNG.sync.read(Buffer.from(shotOff));
    shadowPx = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      if (Math.abs(a.data[i] - b.data[i]) > 8 ||
          Math.abs(a.data[i + 1] - b.data[i + 1]) > 8 ||
          Math.abs(a.data[i + 2] - b.data[i + 2]) > 8) shadowPx++;
    }
  } catch { /* pngjs absent: byte comparison below still gates */ }
  check('hero shadow toggle off changes presented pixels',
    shadowPx > 500 || (shadowPx < 0 && typeof shotOn.equals === 'function' &&
      !shotOn.equals(shotOff)),
    shadowPx >= 0 ? `${shadowPx} pixels changed` :
      'pngjs absent, screenshot bytes differ');
  await page.click('[data-candela-hero] [data-shadow-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.hero?.shadowsOn === true,
    { timeout: 10000 });
  check('hero shadow toggle on', true);
  await page.click('[data-candela-hero] [data-orbit-toggle]');

  const heroCamBefore = await page.evaluate(
    () => window.__candelaLanding.hero.camera);
  await dragCanvas('[data-candela-hero] canvas');
  const heroCamAfter = await page.evaluate(
    () => window.__candelaLanding.hero.camera);
  check('hero camera drag-orbits',
    Math.abs(heroCamAfter.yaw - heroCamBefore.yaw) > 0.1,
    `yaw ${heroCamBefore.yaw} -> ${heroCamAfter.yaw}`);

  if (screenshot) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await new Promise((r) => setTimeout(r, 800));
    await page.screenshot({ path: screenshot });
    console.log(`screenshot -> ${screenshot}`);
  }
  }

  if (runSection('audit')) {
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
      magentaVar: getComputedStyle(document.documentElement)
        .getPropertyValue('--candela-magenta').trim(),
      periwinkleVar: getComputedStyle(document.documentElement)
        .getPropertyValue('--candela-periwinkle').trim(),
      flameVar: getComputedStyle(document.documentElement)
        .getPropertyValue('--candela-flame').trim(),
      redVar: getComputedStyle(document.documentElement)
        .getPropertyValue('--candela-red').trim(),
      gradientVar: getComputedStyle(document.documentElement)
        .getPropertyValue('--candela-gradient').trim(),
      btnGradientVar: getComputedStyle(document.documentElement)
        .getPropertyValue('--candela-gradient-btn').trim(),
      runBg: (() => { const el = document.querySelector(
        '[data-candela-python] [data-run]');
        return el ? getComputedStyle(el).backgroundImage : null; })(),
      panelBgs: [...document.querySelectorAll(
        '.candela-controls, .candela-readout, .candela-titlebar')]
        .map((el) => getComputedStyle(el).backgroundColor),
      italics,
      title: document.title,
      bodyText: document.body.innerText,
      titlebars: [...document.querySelectorAll('.candela-titlebar .path')]
        .map((el) => el.textContent.trim()),
      editableBadge: document.querySelector('.candela-edit-badge')
        ?.textContent.trim() ?? null,
      runLabel: document.querySelector('[data-candela-python] [data-run]')
        ?.textContent.trim() ?? null,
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
  check('mockup pastel palette, no saturated pink',
    audit.magentaVar === '#b83a6e' &&
      audit.periwinkleVar === '#7d8cff',
    `magenta ${audit.magentaVar}, periwinkle ${audit.periwinkleVar}`);

  check('red-to-blue palette, no orange accent',
    audit.flameVar === '' && audit.redVar === '#e63a4e' &&
      /#8ecfff/.test(audit.gradientVar) && /#e63a4e/.test(audit.gradientVar),
    `flame '${audit.flameVar}', red ${audit.redVar}, gradient ${audit.gradientVar}`);
  check('button gradient is the smooth multi-stop ramp',
    (audit.btnGradientVar.match(/#[0-9a-f]{6}/gi) ?? []).length >= 6 &&
      /linear-gradient/.test(audit.runBg ?? ''),
    `btn ${audit.btnGradientVar} / run ${audit.runBg}`);
  check('pitch black panels',
    audit.panelBgs.length > 0 &&
      audit.panelBgs.every((bg) => bg === 'rgb(0, 0, 0)'),
    audit.panelBgs.join(' | '));
  check('candle lingo kept to the tagline',
    (audit.bodyText.match(/candle/gi) ?? []).length <= 3 &&
      !/warm candle|wax/i.test(audit.bodyText),
    `${(audit.bodyText.match(/candle/gi) ?? []).length} candle mentions`);
  check('no fictional commands in window headers',
    !/candela run|python3 scene/.test(audit.bodyText) &&
      audit.titlebars.every((s) => !s.startsWith('$')),
    audit.titlebars.join(' | '));
  check('python editor clearly editable',
    /editable/.test(audit.editableBadge ?? '') &&
      /Run/.test(audit.runLabel ?? ''),
    `${audit.editableBadge} / ${audit.runLabel}`);
  }

  if (runSection('python')) {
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
  await page.click('[data-candela-python] [data-add-box]');
  await page.waitForFunction(
    (before) => window.__candelaLanding?.python?.addedBoxes >= 1 &&
      window.__candelaLanding.python.bodyCount > before,
    { timeout: 30000 }, pyAfter.state.bodyCount);
  const pyAdded = await page.evaluate(
    () => window.__candelaLanding.python);
  check('python Add box drops a body',
    pyAdded.addedBoxes >= 1 &&
      pyAdded.bodyCount > pyAfter.state.bodyCount,
    `${pyAfter.state.bodyCount} -> ${pyAdded.bodyCount} bodies`);
  const pyCamBefore = pyAdded.camera;
  await dragCanvas('[data-candela-python] canvas');
  const pyCamAfter = await page.evaluate(
    () => window.__candelaLanding.python.camera);
  check('python camera drag-orbits',
    Math.abs(pyCamAfter.yaw - pyCamBefore.yaw) > 0.1,
    `yaw ${pyCamBefore.yaw} -> ${pyCamAfter.yaw}`);
  }

  if (runSection('typescript')) {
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
  const tsCode = await page.evaluate(() => {
    const el = document.querySelector(
      '[data-candela-typescript] [data-ts-code]');
    const label = document.querySelector(
      '[data-candela-typescript] .candela-code-label');
    const tokenColors = {};
    for (const cls of ['tok-kw', 'tok-type', 'tok-str', 'tok-num',
      'tok-fn', 'tok-prop']) {
      const tok = el?.querySelector('.' + cls);
      tokenColors[cls] = tok
        ? getComputedStyle(tok).color : null;
    }
    const rect = el?.getBoundingClientRect();
    return { text: el?.textContent ?? '', label: label?.textContent ?? '',
      visible: !!el && rect.height > 40,
      tokenColors,
      // Contained box: never wider than the viewport, capped
      // height with internal scroll instead of a page-long slab.
      contained: !!rect && rect.width <= window.innerWidth &&
        rect.height <= 24 * 16 + 2 &&
        el.scrollHeight >= el.clientHeight };
  });
  check('typescript shown as labelled code block',
    tsCode.visible && tsCode.text.includes('PhysicsWorld') &&
      tsCode.text.includes('shadow: true') &&
      /scene\.ts/.test(tsCode.label),
    tsCode.label.trim());
  const distinctTokenColors = new Set(
    Object.values(tsCode.tokenColors).filter(Boolean));
  check('typescript code syntax-coloured by token type',
    distinctTokenColors.size >= 5,
    [...distinctTokenColors].join(' '));
  check('typescript code box contained (internal scroll)',
    tsCode.contained);
  const pyTokens = await page.evaluate(() => {
    const el = document.querySelector(
      '[data-candela-python] [data-highlight]');
    const colors = new Set();
    for (const tok of el?.querySelectorAll('[class^="tok-"]') ?? []) {
      colors.add(getComputedStyle(tok).color);
    }
    return { count: el?.querySelectorAll('[class^="tok-"]').length ?? 0,
      colors: colors.size };
  });
  check('python editor syntax-coloured like typescript',
    pyTokens.count > 20 && pyTokens.colors >= 5,
    `${pyTokens.count} tokens, ${pyTokens.colors} colours`);
  check('typescript shadows on', ts.shadowsOn === true);
  const tsCamBefore = ts.camera;
  await dragCanvas('[data-candela-typescript] canvas');
  const tsCamAfter = await page.evaluate(
    () => window.__candelaLanding.typescript.camera);
  check('typescript camera drag-orbits',
    Math.abs(tsCamAfter.yaw - tsCamBefore.yaw) > 0.1,
    `yaw ${tsCamBefore.yaw} -> ${tsCamAfter.yaw}`);
  }

  if (runSection('atrium')) {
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
  check('atrium stylized + shadows on by default',
    atrium.stylized === true && atrium.shadowsOn === true);
  await page.click('[data-candela-atrium] [data-stylized-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.atrium?.stylized === false &&
      window.__candelaLanding.atrium.frame > 5,
    { timeout: 30000 });
  check('atrium stylized toggle off (natural grade)', true);
  await page.click('[data-candela-atrium] [data-stylized-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.atrium?.stylized === true,
    { timeout: 30000 });
  check('atrium stylized toggle on', true);
  await page.click('[data-candela-atrium] [data-shadow-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.atrium?.shadowsOn === false,
    { timeout: 10000 });
  check('atrium shadow toggle off', true);
  await page.click('[data-candela-atrium] [data-shadow-toggle]');
  await page.waitForFunction(
    () => window.__candelaLanding?.atrium?.shadowsOn === true,
    { timeout: 10000 });
  const atriumCamBefore = await page.evaluate(
    () => window.__candelaLanding.atrium.camera);
  await dragCanvas('[data-candela-atrium] canvas');
  const atriumCamAfter = await page.evaluate(
    () => window.__candelaLanding.atrium.camera);
  check('atrium camera drag-orbits',
    Math.abs(atriumCamAfter.yaw - atriumCamBefore.yaw) > 0.1,
    `yaw ${atriumCamBefore.yaw} -> ${atriumCamAfter.yaw}`);
  }

  if (runSection('order')) {
  // Order: Python section before TypeScript section.
  const order = await page.evaluate(() => {
    const py = document.querySelector('[data-candela-python]');
    const tsEl = document.querySelector('[data-candela-typescript]');
    return !!(py.compareDocumentPosition(tsEl) &
      Node.DOCUMENT_POSITION_FOLLOWING);
  });
  check('python example before typescript', order);
  }
  if (runSection('webgpu')) {
  // WebGPU lane (#395): the embeds default to WebGL2 on the landing
  // page; load the same page with ?api=webgpu in a SwiftShader
  // WebGPU browser and prove hero + atrium actually render on the
  // WebGPU backend (lane is renderer.backend, not a self-report).
  const gpuBrowser = await puppeteer.launch(
    launchOptions('webgpu', null, '1280,900'));
  const gpuPage = await gpuBrowser.newPage();
  try {
    await gpuPage.goto(`${base}/lumen-engine/?api=webgpu`,
      { waitUntil: 'domcontentloaded', timeout: 60000 });
    await gpuPage.evaluate(() => {
      document.querySelector('[data-candela-hero]')
        .scrollIntoView({ block: 'center' });
    });
    await gpuPage.waitForFunction(
      () => window.__candelaLanding?.hero?.ok &&
        window.__candelaLanding.hero.frame > 5,
      { timeout: 60000 });
    const gpuHero = await gpuPage.evaluate(
      () => window.__candelaLanding.hero);
    check('landing hero on WebGPU lane', gpuHero.lane === 'webgpu',
      `lane ${gpuHero.lane}, ${gpuHero.probeCount} probes`);
    await gpuPage.evaluate(() => {
      document.querySelector('[data-candela-atrium]')
        .scrollIntoView({ block: 'center' });
    });
    await gpuPage.waitForFunction(
      () => window.__candelaLanding?.atrium?.ok &&
        window.__candelaLanding.atrium.frame > 5,
      { timeout: 60000 });
    const gpuAtrium = await gpuPage.evaluate(
      () => window.__candelaLanding.atrium);
    check('landing atrium on WebGPU lane',
      gpuAtrium.lane === 'webgpu' && gpuAtrium.probeCount > 0,
      `lane ${gpuAtrium.lane}, ${gpuAtrium.probeCount} probes`);
  } catch (e) {
    check('landing WebGPU lane', false, e.message);
  } finally {
    await gpuBrowser.close();
  }
  }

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
