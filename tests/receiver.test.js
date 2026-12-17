'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('./gas_mock');

const SECRET = 'unit-test-secret';
const post = (env, obj, parameter = {}) =>
  env.g.doPost({ parameter, postData: { contents: typeof obj === 'string' ? obj : JSON.stringify(obj) } }).getContent();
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
  post(env, snapshot({ close: 2, bar_close_ms: Date.UTC(2026, 11, 4, 14, 40) }));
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
  assert.equal(env.sheets.Debug.rows[1][1], 'unauthorized snapshot: wrong or missing secret');
  assert.ok(!JSON.stringify(env.sheets.Debug.rows).includes('guess'));
});

test('if WEBHOOK_SECRET is not configured, every payload is rejected (fail closed)', () => {
  const env = fresh({});
  assert.equal(post(env, snapshot({ secret: '' })), 'misconfigured');
  assert.equal(post(env, snapshot({ secret: undefined })), 'misconfigured');
  assert.equal(env.sheets.Latest, undefined);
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

test('plain-text and empty bodies are traced in Debug', () => {
  const env = fresh();
  assert.equal(post(env, 'SHORT | CONFIRMED | Close=21000'), 'ok');
  assert.equal(post(env, ''), 'ok');
  assert.deepEqual(env.sheets.Debug.rows.slice(1).map((r) => r[1]),
    ['plain-text alert', 'empty body']);
});

test('Debug log is capped: trimmed in batches, newest kept', () => {
  const env = fresh();
  const cap = env.run('MAX_DEBUG_ROWS'), batch = env.run('TRIM_BATCH');
  for (let i = 0; i < cap + batch; i++) post(env, 'noise ' + i);
  const rows = env.sheets.Debug.rows;
  assert.equal(rows.length, cap + 1);
  assert.equal(rows[cap][2], 'noise ' + (cap + batch - 1));
});

test('a header-only tab with an old schema is migrated to the new header', () => {
  const env = fresh();
  env.g.SpreadsheetApp.getActiveSpreadsheet().insertSheet('Events').appendRow(['received_ct', 'message']);
  post(env, { type: 'event', secret: SECRET, event: 'DEVELOPING', bar_close_ms: 1 });
  assert.equal(env.sheets.Events.rows[0][2], 'sym');
  assert.equal(env.sheets.Events.rows.length, 2);
});

// ---------- Queue, replay and ordering (INC-008) ----------

const withInbox = () => { const env = fresh(); env.g.setupReceiver(); return env; };

test('a busy lock queues the message without its secret, and the next write drains it', () => {
  const env = withInbox();
  env.lock.free = false;
  assert.equal(post(env, snapshot({ sym: 'MES1!' })), 'queued');
  assert.equal(env.sheets.Inbox.rows.length, 2);
  assert.ok(!JSON.stringify(env.sheets).includes(SECRET));
  env.lock.free = true;
  assert.equal(post(env, snapshot()), 'ok');
  assert.equal(env.sheets.Inbox.rows.length, 1);            // header only
  assert.deepEqual(env.sheets.Snapshots.rows.slice(1).map((r) => r[0]), ['MNQ1!', 'MES1!']);
});

test('if the queue is unavailable the loss is recorded, never silent', () => {
  const env = fresh();                                      // setupReceiver not run: no Inbox tab
  env.lock.free = false;
  assert.equal(post(env, snapshot()), 'busy');
  assert.equal(env.sheets.Debug.rows[1][1], 'busy: snapshot dropped');
});

test('a redelivered message is written once', () => {
  const env = fresh();
  assert.equal(post(env, snapshot()), 'ok');
  assert.equal(post(env, snapshot()), 'duplicate');
  assert.equal(env.sheets.Snapshots.rows.length, 2);
});

test('a message queued twice is drained once', () => {
  const env = withInbox();
  env.lock.free = false;
  post(env, snapshot({ sym: 'MES1!' }));
  post(env, snapshot({ sym: 'MES1!' }));
  env.lock.free = true;
  post(env, snapshot());
  assert.equal(env.sheets.Snapshots.rows.filter((r) => r[0] === 'MES1!').length, 1);
});

test('a late message with an older bar is logged but never overwrites Latest', () => {
  const env = fresh();
  const t = Date.UTC(2026, 11, 4, 14, 35);
  post(env, snapshot({ close: 200, bar_close_ms: t }));
  post(env, snapshot({ close: 100, bar_close_ms: t - 300000 }));
  assert.equal(env.sheets.Latest.rows[1][env.run('FIELDS').indexOf('close')], 200);
  assert.equal(env.sheets.Snapshots.rows.length, 3);
});

// ---------- Text token and log hygiene ----------

test('with REQUIRE_TEXT_TOKEN on, untokened text is dropped and cannot flood the audit log', () => {
  const env = fresh({ WEBHOOK_SECRET: SECRET, TEXT_TOKEN: 'tok', REQUIRE_TEXT_TOKEN: 'true' });
  for (let i = 0; i < 20; i++) assert.equal(post(env, 'junk ' + i), 'ignored');
  assert.equal(env.sheets.Debug.rows.length, 2);            // header + one note
  assert.equal(post(env, 'real alert', { k: 'tok' }), 'ok');
  assert.equal(env.sheets.Debug.rows[2][3], 'token');
});

test('malformed or unknown JSON is logged without its body, which may hold the secret', () => {
  const env = fresh();
  assert.equal(post(env, '{"type":"snapshot","secret":"' + SECRET + '","sym":'), 'bad json');
  assert.equal(post(env, { type: 'other', secret: SECRET }), 'ok');
  assert.ok(!JSON.stringify(env.sheets.Debug.rows).includes(SECRET));
});

test('a missing secret is never cached: adding one works on the next request', () => {
  const env = fresh({});
  post(env, snapshot());
  env.props.WEBHOOK_SECRET = SECRET;
  assert.equal(post(env, snapshot()), 'ok');
});
