'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('./gas_mock');

// Central time helper: 2026-12-07 is a Monday. CST = UTC-6.
const ct = (d, h, mi) => Date.UTC(2026, 11, d, h + 6, mi);
const MIN = 60000;
const fresh = (now, props = {}) => loadGas(['ops_scheduler.gs'], { now, props: { ALERT_EMAIL: 'ops@example.com', ...props } });

// Fills Latest with one row per expected chart, each `ageMin` old.
function feed(env, nowMs, ageMin) {
  const ss = env.g.SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName('Latest') || ss.insertSheet('Latest');
  sh.rows.length = 0;
  sh.appendRow(['sym', 'tf', 'bar_close_ms']);
  env.run('EXPECTED_CHARTS').forEach((x) => sh.appendRow([x.sym, x.tf, nowMs - ageMin * MIN]));
}
const watch = (env, ms, used = 0) => { env.setNow(ms); env.g.watchdog_(env.g.clock_(new Date(ms)), used); };

test('market clock: open, daily halt, weekend', () => {
  const env = fresh(ct(7, 9, 0));
  const c = (ms) => env.g.clock_(new Date(ms));
  assert.equal(c(ct(7, 9, 0)).open, true);
  assert.equal(c(ct(7, 16, 30)).halt, true);
  assert.equal(c(ct(11, 16, 0)).closed, true);     // Friday close
  assert.equal(c(ct(13, 16, 59)).closed, true);    // Sunday before the reopen
  assert.equal(c(ct(13, 17, 0)).open, true);
});

test('a failing job is recorded, does not stop the next one, and is marked resolved after a clean run', () => {
  const env = fresh(ct(7, 9, 0));
  env.run(`var ran = 0; JOBS.length = 0;
    JOBS.push({ name: 'bad', stopAt: null, due: () => true, run: () => { if (!ran) throw new Error('boom'); } });
    JOBS.push({ name: 'good', stopAt: null, due: () => true, run: () => { ran++; } });`);
  env.g.opsTick();
  assert.equal(env.run('ran'), 1);
  assert.equal(JSON.parse(env.props.LAST_ERROR).message, 'boom');
  env.g.opsTick();
  assert.ok(JSON.parse(env.props.LAST_ERROR).resolved);
  assert.equal(JSON.parse(env.props.JOB_MS).n.good, 2);
});

test('load is shed in tiers and the watchdog keeps running', () => {
  const env = fresh(ct(7, 9, 0));
  env.run(`var log = []; JOBS.length = 0;
    JOBS.push({ name: 'optional', stopAt: BUDGET.hard, due: () => true, run: () => log.push('optional') });
    JOBS.push({ name: 'scoring', stopAt: BUDGET.critical, due: () => true, run: () => log.push('scoring') });
    JOBS.push({ name: 'watchdog', stopAt: null, due: () => true, run: () => log.push('watchdog') });`);
  const at = (min) => {
    env.props.RUNTIME = JSON.stringify({ day: '2026-12-07', ms: min * MIN });
    env.run('log.length = 0'); env.g.opsTick(); return [...env.run('log')];
  };
  assert.deepEqual(at(10), ['optional', 'scoring', 'watchdog']);
  assert.deepEqual(at(84), ['scoring', 'watchdog']);
  assert.deepEqual(at(88), ['watchdog']);
  assert.deepEqual([...env.g.pausedJobs_(88)], ['optional', 'scoring']);
});

test('the runtime budget resets on a new day', () => {
  const env = fresh(ct(8, 0, 1), { RUNTIME: JSON.stringify({ day: '2026-12-07', ms: 89 * MIN }) });
  assert.equal(env.g.runtimeUsedMin_(), 0);
});

test('after the 17:00 reopen a 4-hour chart waits for its first bar instead of reading STALE', () => {
  const env = fresh(ct(7, 19, 0));
  const x = { tf: '240', maxMin: 250 }, before = ct(7, 16, 0);
  const at = (h, mi) => env.g.chartStatus_(x, before, env.g.clock_(new Date(ct(7, h, mi))));
  assert.equal(at(21, 0), 'WAITING FIRST BAR');
  assert.equal(env.g.chartStatus_({ tf: '1', maxMin: 5 }, before, env.g.clock_(new Date(ct(7, 17, 10)))), 'STALE');
});

test('one e-mail per problem: repeats are limited, then a recovery notice', () => {
  const t = ct(7, 9, 0);
  const env = fresh(t);
  feed(env, t, 400);
  for (let i = 0; i < 20; i++) watch(env, t + i * 10 * MIN);      // 3 h 10 min of checks
  assert.equal(env.mails.length, 3);
  const later = t + 200 * MIN;
  feed(env, later, 1);
  watch(env, later);
  assert.equal(env.mails.length, 4);
  assert.match(env.mails[3].subject, /recovered/);
});

test('optional charts and closed markets never alert', () => {
  const t = ct(7, 9, 0);
  const env = fresh(t);
  feed(env, t, 1);
  env.sheets.Latest.rows.find((r) => r[0] === 'MYM1!')[2] = t - 600 * MIN;   // optional chart
  watch(env, t);
  feed(env, t, 400);
  watch(env, ct(12, 12, 0));                                        // Saturday
  assert.equal(env.mails.length, 0);
});

test('an unauthorized request in the last hour raises an alert', () => {
  const t = ct(7, 9, 0);
  const env = fresh(t);
  feed(env, t, 1);
  const dbg = env.g.SpreadsheetApp.getActiveSpreadsheet().insertSheet('Debug');
  dbg.appendRow(['received_ct', 'reason']);
  dbg.appendRow(['2026-12-07 08:50:00', 'unauthorized snapshot: wrong or missing secret']);
  watch(env, t);
  assert.match(env.mails[0].subject, /wrong secret/);
});

test('a failure while drawing the Health tab cannot silence the alert', () => {
  const t = ct(7, 9, 0);
  const env = fresh(t);
  feed(env, t, 400);
  const health = env.g.SpreadsheetApp.getActiveSpreadsheet().insertSheet('Health');
  health.getRange = () => { throw new Error('range size mismatch'); };
  assert.throws(() => watch(env, t), /mismatch/);
  assert.equal(env.mails.length, 1);
});
