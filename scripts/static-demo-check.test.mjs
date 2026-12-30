// #244 S7: unit tests for the hardened static-demo verdict. Each case
// is a silent-pass hole from the audit, now red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyDemoHtml, parseJsonReports, verdictFor } from './static-demo-check.mjs';

const base = { initError: null, hasCandela: true, ok: true, out: '', pageErrors: [], badRequests: [] };

test('verdict: __candela.ok === true passes', () => {
  assert.deepEqual(verdictFor(base), []);
});

test('verdict: absent ok with __candela present fails (was silent pass)', () => {
  const failures = verdictFor({ ...base, ok: null });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /without ok === true/);
});

test('verdict: ok false fails even with a report line', () => {
  const failures = verdictFor({ ...base, ok: false, out: 'M5_JSON: {"ok":true}' });
  assert.ok(failures.some((f) => /__candela\.ok is false/.test(f)));
});

test('verdict: *_JSON payload with ok:false fails (FAILED-path report)', () => {
  const failures = verdictFor({ ...base, hasCandela: false, ok: null, out: 'FAILED: x\nM5_JSON: {"ok":false}' });
  assert.ok(failures.some((f) => /M5_JSON reports ok:false/.test(f)));
});

test('verdict: positive *_JSON report without __candela passes (m0 spikes)', () => {
  assert.deepEqual(
    verdictFor({ ...base, hasCandela: false, ok: null, out: 'CAPABILITIES_JSON: {"webgpu":true}' }), []);
  assert.deepEqual(
    verdictFor({ ...base, hasCandela: false, ok: null, out: 'READY' }), []);
});

test('verdict: initError / pageerror / bad request all fail', () => {
  assert.ok(verdictFor({ ...base, initError: 'boom' }).length >= 1);
  assert.ok(verdictFor({ ...base, pageErrors: ['x'] }).some((f) => /pageerror/.test(f)));
  assert.ok(verdictFor({ ...base, badRequests: ['u HTTP 404'] }).some((f) => /request failures/.test(f)));
});

test('verdict: nothing published at all fails', () => {
  const failures = verdictFor({ ...base, hasCandela: false, ok: null, out: 'running…' });
  assert.equal(failures.length, 1);
});

test('parseJsonReports: colon and bare forms, unparseable kept null', () => {
  const reports = parseJsonReports('A_JSON: {"ok":true}\nB_JSON {"n":1}\nC_JSON: {oops}');
  assert.deepEqual(reports.map((r) => r.name), ['A_JSON', 'B_JSON', 'C_JSON']);
  assert.equal(reports[0].payload.ok, true);
  assert.equal(reports[2].payload, null);
});

test('classifyDemoHtml: marker required, else undiscovered', () => {
  assert.equal(classifyDemoHtml('x/index.html', '<pre id="out">running…</pre>'), 'checked');
  assert.equal(classifyDemoHtml('x/index.html', '<html>hi</html>'), 'undiscovered');
});
