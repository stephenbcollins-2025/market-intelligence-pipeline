'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('./gas_mock');

const SECRET = 'unit-test-secret';
const post = (env, obj) =>
  env.g.doPost({ postData: { contents: typeof obj === 'string' ? obj : JSON.stringify(obj) } }).getContent();
const fresh = (props = { WEBHOOK_SECRET: SECRET }) =>
  loadGas(['receiver.gs'], { props, now: Date.UTC(2026, 11, 4, 14, 35) });

const snapshot = (over = {}) => Object.assign({
  type: 'snapshot', secret: SECRET, ver: 'v16', sym: 'MNQ1!', tf: '5',
  bar_close_ms: Date.UTC(2026, 11, 4, 14, 35), close: 21000.25, state: 'S CONFIRMED B', edge: -18
}, over);

test('valid snapshot is written to Latest and Snapshots, without the secret', () => {
  const env = fresh();
  assert.equal(post(env, snapshot()), 'ok');
  const fields = env.run('FIELDS');
  assert.equal(env.sheets.Latest.rows.length, 2);
  assert.equal(env.sheets.Snapshots.rows.length, 2);
  const row = env.sheets.Snapshots.rows[1];
  assert.equal(row[fields.indexOf('sym')], 'MNQ1!');
  assert.equal(row[fields.indexOf('bar_close_ct')], '2026-12-04 08:35');   // converted to Central
  assert.ok(!JSON.stringify(env.sheets).includes(SECRET), 'secret must never reach the Sheet');
});

test('Latest keeps one row per symbol + timeframe (upsert), Snapshots keeps history', () => {
  const env = fresh();
  post(env, snapshot({ close: 1 }));
  post(env, snapshot({ close: 2 }));
  post(env, snapshot({ tf: '30', close: 3 }));
  const closeCol = env.run('FIELDS').indexOf('close');
  assert.equal(env.sheets.Latest.rows.length, 3);           // header + MNQ/5 + MNQ/30
  assert.equal(env.sheets.Latest.rows[1][closeCol], 2);     // overwritten in place
  assert.equal(env.sheets.Snapshots.rows.length, 4);        // header + 3 appends
});

test('valid event lands in Events with the 15-column schema', () => {
  const env = fresh();
  const res = post(env, { type: 'event', secret: SECRET, sym: 'MNQ1!', tf: '5', event: 'CONFIRMED',
    side: 'SHORT', grade: 'B', score: 66, stop: 21030, stop_pts: 29.75, size: 4, bar_close_ms: 1 });
  assert.equal(res, 'ok');
  assert.equal(env.sheets.Events.rows[0].length, 15);
  assert.equal(env.sheets.Events.rows[1][4], 'CONFIRMED');
});

test('wrong secret is rejected, audited in Debug, and the payload is withheld', () => {
  const env = fresh();
  assert.equal(post(env, snapshot({ secret: 'guess' })), 'unauthorized');
  assert.equal(env.sheets.Latest, undefined);
  assert.equal(env.sheets.Debug.rows[1][1], 'snapshot: wrong secret');
  assert.ok(!JSON.stringify(env.sheets.Debug.rows).includes('guess'));
});

test('if WEBHOOK_SECRET is not configured, every payload is rejected (fail closed)', () => {
  const env = fresh({});
  assert.equal(post(env, snapshot({ secret: '' })), 'unauthorized');
  assert.equal(post(env, snapshot({ secret: undefined })), 'unauthorized');
});

test('unknown keys are never written (column allow-list)', () => {
  const env = fresh();
  post(env, snapshot({ injected: '=IMPORTXML("http://evil")' }));
  assert.ok(!JSON.stringify(env.sheets.Snapshots.rows).includes('IMPORTXML'));
});

test('formula strings in allowed fields are neutralised (CSV/formula injection)', () => {
  const env = fresh();
  post(env, snapshot({ state: '=HYPERLINK("http://evil","click")', edge: -18 }));
  const fields = env.run('FIELDS');
  const row = env.sheets.Snapshots.rows[1];
  assert.equal(row[fields.indexOf('state')], '\'=HYPERLINK("http://evil","click")');
  assert.equal(row[fields.indexOf('edge')], -18);   // numbers untouched
});

test('plain-text and empty bodies are ignored but traced in Debug', () => {
  const env = fresh();
  assert.equal(post(env, 'SHORT | CONFIRMED | Close=21000'), 'ignored');
  assert.equal(post(env, ''), 'ignored');
  assert.deepEqual(env.sheets.Debug.rows.slice(1).map((r) => r[1]),
    ['plain-text alert (events arrive as JSON)', 'empty body']);
});

test('Debug log is capped (oldest rows trimmed)', () => {
  const env = fresh();
  for (let i = 0; i < 310; i++) post(env, 'noise ' + i);
  assert.equal(env.sheets.Debug.rows.length, 301);
  assert.equal(env.sheets.Debug.rows[300][2], 'noise 309');   // newest at the bottom
});

test('a header-only tab with an old schema is migrated to the new header', () => {
  const env = fresh();
  env.g.SpreadsheetApp.getActiveSpreadsheet().insertSheet('Events').appendRow(['received_ct', 'message']);
  post(env, { type: 'event', secret: SECRET, event: 'DEVELOPING', bar_close_ms: 1 });
  assert.equal(env.sheets.Events.rows[0][2], 'sym');
  assert.equal(env.sheets.Events.rows.length, 2);
});
