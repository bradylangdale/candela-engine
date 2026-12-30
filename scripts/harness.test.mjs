import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchOptions, resolveExecutable, summarizeAdapter, classifyAdapterNull, isSoftwareAdapter,
  PROFILES } from './harness.mjs';

test('launchOptions: webgl2 keeps SwiftShader, no ignoreDefaultArgs', () => {
  const o = launchOptions('webgl2');
  assert.equal(o.headless, true);
  assert.ok(o.args.includes('--use-angle=swiftshader'));
  assert.ok(o.args.includes('--enable-unsafe-swiftshader'));
  assert.deepEqual(o.ignoreDefaultArgs, []);
});

test('launchOptions: webgpu-vulkan drops puppeteer swiftshader-webgl default', () => {
  const o = launchOptions('webgpu-vulkan');
  assert.ok(o.args.includes('--use-angle=vulkan'));
  assert.ok(o.args.includes('--use-vulkan=swiftshader'));
  assert.deepEqual(o.ignoreDefaultArgs, ['--use-angle=swiftshader-webgl']);
});

test('launchOptions: webgpu preset uses swiftshader adapter, no vulkan angle', () => {
  const o = launchOptions('webgpu');
  assert.ok(o.args.includes('--use-webgpu-adapter=swiftshader'));
  assert.ok(!o.args.includes('--use-angle=vulkan'));
});

test('launchOptions: unknown profile throws', () => {
  assert.throws(() => launchOptions('bogus'), /unknown launch profile/);
});

test('resolveExecutable: explicit path and CHROME_PATH win, bare name falls back to /usr/bin', async () => {
  assert.equal(resolveExecutable('/opt/chrome'), '/opt/chrome');
  const prev = process.env.CHROME_PATH;
  process.env.CHROME_PATH = '/usr/bin/chromium';
  try { assert.equal(resolveExecutable(), '/usr/bin/chromium'); }
  finally { if (prev === undefined) delete process.env.CHROME_PATH; else process.env.CHROME_PATH = prev; }
  // No CHROME_PATH: first existing candidate wins in order —
  // /usr/bin (Linux CI), then Program Files chrome.exe (Windows CI,
  // e.g. the tauri gate on windows-latest) — else the bare name.
  const { existsSync } = await import('node:fs');
  const had = process.env.CHROME_PATH;
  delete process.env.CHROME_PATH;
  try {
    const expected = [
      '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    ].find((c) => existsSync(c)) ?? 'google-chrome-stable';
    assert.equal(resolveExecutable(), expected);
  }
  finally { if (had !== undefined) process.env.CHROME_PATH = had; }
});

test('summarizeAdapter: info + fallback + preference recorded', () => {
  const s = summarizeAdapter(
    { info: { vendor: 'Google LLC', device: 'SwiftShader Device', architecture: 'swiftshader' }, isFallbackAdapter: true },
    'high-performance');
  assert.deepEqual(s, { present: true, powerPreference: 'high-performance',
    vendor: 'Google LLC', device: 'SwiftShader Device', architecture: 'swiftshader', isFallbackAdapter: true });
  assert.equal(isSoftwareAdapter(s), true);
});

test('summarizeAdapter: missing info degrades to nulls, never throws', () => {
  const s = summarizeAdapter({}, undefined);
  assert.deepEqual(s, { present: true, powerPreference: null, vendor: null, device: null,
    architecture: null, isFallbackAdapter: null });
  assert.equal(isSoftwareAdapter(s), false);
  assert.equal(summarizeAdapter(null).present, false);
});

test('launchOptions: windowSize overrides the profile --window-size', () => {
  const o = launchOptions('webgl2', undefined, '1920,1080');
  assert.ok(o.args.includes('--window-size=1920,1080'));
  assert.ok(!o.args.includes('--window-size=960,540'));
});

test('isSoftwareAdapter: known software strings reject fallback=false adapters', () => {
  for (const s of [
    { vendor: 'Google LLC', device: 'SwiftShader Device', architecture: 'swiftshader', isFallbackAdapter: false },
    { vendor: 'Mesa', device: 'llvmpipe (LLVM 15.0.7)', architecture: null, isFallbackAdapter: null },
    { vendor: 'Mesa', device: 'llvmpipe', architecture: 'lavapipe', isFallbackAdapter: null },
    { vendor: 'Microsoft', device: 'Microsoft Basic Render Driver', architecture: null, isFallbackAdapter: false },
  ]) assert.equal(isSoftwareAdapter(s), true);
  assert.equal(isSoftwareAdapter({ vendor: 'NVIDIA', device: 'GeForce RTX 4070 Ti SUPER', architecture: 'nvidia', isFallbackAdapter: false }), false);
});

test('classifyAdapterNull: explicit reason, not "no WebGPU"', () => {
  const r = classifyAdapterNull(3);
  assert.match(r, /after 3 attempt/);
  assert.match(r, /Vulkan loader/);
  assert.ok(!r.includes('"no WebGPU"') || r.includes('not "no WebGPU"'));
});

test('PROFILES: every profile has non-empty args and ignoreDefaultArgs', () => {
  for (const [name, p] of Object.entries(PROFILES)) {
    assert.ok(p.args.length > 0, name);
    assert.ok(Array.isArray(p.ignoreDefaultArgs), name);
  }
});

// #244 S2: shared harness helpers.
import { hasFlag, opt, pixelStats, serveDir } from './harness.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('opt/hasFlag parse argv', () => {
  const argv = ['--url', 'http://x', '--drop-ground'];
  assert.equal(opt('url', 'dflt', argv), 'http://x');
  assert.equal(opt('missing', 'dflt', argv), 'dflt');
  assert.equal(opt('drop-ground', 'dflt', argv), 'dflt'); // flag, no value
  assert.ok(hasFlag('drop-ground', argv));
  assert.ok(!hasFlag('nope', argv));
});

test('pixelStats: nonBg ratio, distinct, tones, meanLum', () => {
  // 2x2: clear, clear-ish (within tolerance), red, green.
  const data = new Uint8Array([
    5, 10, 31, 255, 8, 12, 35, 255,
    255, 0, 0, 255, 0, 255, 0, 255,
  ]);
  const s = pixelStats(data, 2, 2, { bg: [5, 10, 31], tolerance: 8 });
  assert.equal(s.total, 4);
  assert.equal(s.nonBg, 2);
  assert.equal(s.nonBgRatio, 0.5);
  assert.equal(s.distinct, 4);
  assert.ok(s.meanLum > 0);
  const blank = pixelStats(new Uint8Array(4 * 4).fill(0), 2, 2);
  assert.equal(blank.nonBg, 0);
  assert.equal(blank.distinct, 1);
});

test('serveDir serves exact files, 404s missing, blocks traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'candela-harness-'));
  writeFileSync(join(dir, 'index.html'), '<html>hi</html>');
  writeFileSync(join(dir, 'a.js'), 'export {}');
  const { base, close } = await serveDir(dir);
  try {
    const ok = await fetch(`${base}/a.js`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /text\/javascript/);
    assert.equal((await fetch(`${base}/missing.js`)).status, 404);
    assert.equal((await fetch(`${base}/..%2fsecret`)).status, 404);
    const idx = await fetch(`${base}/`);
    assert.equal(idx.status, 200);
  } finally {
    await close();
  }
});

test('serveDir aliases map a pathname to a file outside the root', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lumen-harness-alias-'));
  writeFileSync(join(dir, 'sibling.py'), 'print(1)');
  const { base, close } = await serveDir(dir, {
    aliases: { '/apps/web/sibling.py': join(dir, 'sibling.py') },
  });
  try {
    const aliased = await fetch(`${base}/apps/web/sibling.py`);
    assert.equal(aliased.status, 200);
    assert.match(aliased.headers.get('content-type'), /text\/plain/);
    assert.equal(await aliased.text(), 'print(1)');
    assert.equal((await fetch(`${base}/apps/web/nope.py`)).status, 404);
  } finally {
    await close();
  }
});

test('decodePng decodes an RGBA screenshot-style PNG', async () => {
  const { deflateSync } = await import('node:zlib');
  const { decodePng } = await import('./harness.mjs');
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  // One scanline, filter 0: red pixel, green pixel.
  const raw = Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255]);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const img = decodePng(png);
  assert.equal(img.w, 2);
  assert.equal(img.h, 1);
  assert.deepEqual([...img.px], [255, 0, 0, 255, 0, 255, 0, 255]);
});
