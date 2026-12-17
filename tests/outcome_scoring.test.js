'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('./gas_mock');

const { g } = loadGas(['outcome_scoring.gs']);
const MIN = 60000, T = Date.UTC(2026, 11, 7, 15, 0);
const long = { ms: T, side: 'LONG', entry: 100, stop: 90, target: 110 };
const bar = (m, high, low, close) => ({ ms: T + m * MIN, high, low, close });

test('target first, then stop: counted as TARGET, with excursions and R', () => {
  const r = g.scoreSignal_(long, [bar(1, 111, 99, 108), bar(2, 109, 88, 95)], T + 70 * MIN);
  assert.equal(r.firstHit, 'TARGET');
  assert.equal(r.mfe, 11);
  assert.equal(r.mae, 12);
  assert.equal(r.r, -0.5);
  assert.equal(r.status, 'FINAL');
});

test('a bar that touches both is counted as STOP (conservative)', () => {
  assert.equal(g.scoreSignal_(long, [bar(1, 111, 89, 100)], T + 70 * MIN).firstHit, 'STOP');
});

test('shorts are mirrored', () => {
  const r = g.scoreSignal_({ ms: T, side: 'SHORT', entry: 100, stop: 110, target: 90 }, [bar(1, 101, 89, 92)], T + 70 * MIN);
  assert.equal(r.firstHit, 'TARGET');
  assert.equal(r.r, 0.8);
});

test('missing bars become PENDING, then NO DATA, and never a zero result', () => {
  assert.equal(g.scoreSignal_(long, [], T + 30 * MIN).status, 'PENDING');
  const r = g.scoreSignal_(long, [], T + 121 * MIN);
  assert.equal(r.status, 'NO DATA');
  assert.equal(r.r, '');
});

test('verdicts need a sample and a margin', () => {
  const mix = (n, win) => Array.from({ length: n }, (_, i) => (i % 10 < win ? 1 : -1));
  assert.equal(g.verdict_(mix(20, 10)), 'SMALL SAMPLE');
  assert.equal(g.verdict_(mix(100, 5)), 'NOT PROVEN');
  assert.equal(g.verdict_(mix(100, 7)), 'KEEP');
  assert.equal(g.verdict_(mix(100, 3)), 'CUT');
});

test('after a pause, look-back reaches behind the last good run', () => {
  const lastGood = T - 15 * 3600000;
  assert.ok(g.lookbackStartMs_(lastGood, T) < lastGood);
});
