'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('./gas_mock');

// Central time helper: 2026-12-07 is a Monday.
const ct = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h + 6, mi);   // CST = UTC-6

test('toMs_ parses RFC 822, ISO 8601 and bare UTC timestamps', () => {
  const { g } = loadGas(['news_poller.gs']);
  assert.equal(g.toMs_('Fri, 04 Dec 2026 13:30:13 GMT'), Date.UTC(2026, 11, 4, 13, 30, 13));
  assert.equal(g.toMs_('2026-12-04T09:31:52-05:00'), Date.UTC(2026, 11, 4, 14, 31, 52));
  assert.equal(g.toMs_('2026-12-04 13:30:00'), Date.UTC(2026, 11, 4, 13, 30));
  assert.equal(g.toMs_(''), 0);
  assert.equal(g.toMs_('not a date'), 0);
});

test('dueNow_ follows the market: every minute in London/NY, every 5 min evenings, every 15 min when closed', () => {
  const env = loadGas(['news_poller.gs']);
  const due = (ms) => { env.setNow(ms); return env.g.dueNow_(); };
  assert.equal(due(ct(2026, 12, 7, 2, 7)), true);      // Mon 02:07 London
  assert.equal(due(ct(2026, 12, 7, 9, 13)), true);     // Mon 09:13 NY AM
  assert.equal(due(ct(2026, 12, 7, 18, 7)), false);    // Mon 18:07 evening, off-cycle
  assert.equal(due(ct(2026, 12, 7, 18, 10)), true);    // Mon 18:10 evening, 5-min slot
  assert.equal(due(ct(2026, 12, 5, 11, 10)), false);   // Sat 11:10 closed, off-cycle
  assert.equal(due(ct(2026, 12, 5, 11, 15)), true);    // Sat 11:15 closed, 15-min slot
  assert.equal(due(ct(2026, 12, 6, 17, 1)), false);    // Sun 17:01 reopen: evening cadence, off-cycle
  assert.equal(due(ct(2026, 12, 6, 17, 5)), true);     // Sun 17:05 reopen: evening 5-min slot
});

test('appendNew_ keeps only fresh items, skips duplicates, and writes newest at the bottom', () => {
  const now = Date.UTC(2026, 12 - 1, 4, 15, 0);
  const env = loadGas(['news_poller.gs'], { now });
  const ss = env.g.SpreadsheetApp.getActiveSpreadsheet();
  const src = { name: 'investingLive', category: 'squawk' };
  const items = [
    { title: 'US NFP -6K vs +90K expected', pubMs: now - 90 * 60000, key: 'INVEST|a', link: '' },
    { title: 'Old item from last year', pubMs: Date.UTC(2025, 0, 6), key: 'INVEST|old', link: '' },
    { title: 'No date', pubMs: 0, key: 'INVEST|nodate', link: '' },
    { title: 'Canada jobs 23.9K vs 20K', pubMs: now - 88 * 60000, key: 'INVEST|b', link: '' }
  ];
  assert.equal(env.g.appendNew_(ss, src, items, 'now'), 2);
  assert.equal(env.g.appendNew_(ss, src, items, 'now'), 0);                    // same keys again
  assert.equal(env.g.appendNew_(ss, src, [{ title: 'us nfp -6k vs +90k expected', pubMs: now, key: 'INVEST|c' }], 'now'), 0); // same title
  const rows = env.sheets.News.rows;
  assert.equal(rows.length, 3);
  assert.equal(rows[2][3], 'Canada jobs 23.9K vs 20K');                       // newest last
});

test('HTTP 429 puts a source into exponential back-off (10 -> 20 -> 40 -> 60 min cap)', () => {
  let t = ct(2026, 12, 7, 9, 0);
  const resp429 = { getResponseCode: () => 429 };
  const env = loadGas(['news_poller.gs'], {
    now: t,
    fetch: { fetchAll: (reqs) => reqs.map(() => resp429), fetch: () => resp429 }
  });
  const mins = [];
  for (let i = 0; i < 5; i++) {
    env.g.runPoll_();
    const bo = JSON.parse(env.props.NEWS_BACKOFF);
    mins.push(bo.FinancialJuice.mins);
    t = bo.FinancialJuice.until + 60000;   // jump past the pause
    env.setNow(t);
  }
  assert.deepEqual(mins, [10, 20, 40, 60, 60]);
  const statusRow = env.sheets.NewsStatus.rows.find((r) => r[0] === 'FinancialJuice');
  assert.equal(statusRow[6], 'RATE LIMITED');
});

test('the squawk category has a primary and two backups enabled', () => {
  const env = loadGas(['news_poller.gs']);
  const squawk = env.run('SOURCES').filter((s) => s.enabled && s.category === 'squawk').map((s) => s.name);
  assert.deepEqual([...squawk], ['FinancialJuice', 'investingLive', 'Seeking Alpha Breaking']);   // copy out of the sandbox realm
});
