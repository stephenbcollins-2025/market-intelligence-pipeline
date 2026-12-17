'use strict';
// Minimal in-memory stand-ins for the Google Apps Script services the pipeline uses,
// so the .gs files can be unit-tested with Node's built-in test runner (no dependencies).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function makeSheet(name) {
  const rows = [];
  return {
    name,
    rows,
    getLastRow: () => rows.length,
    getMaxRows: () => rows.length + 1000,
    getMaxColumns: () => 100,
    insertRowsAfter: () => {},
    insertColumnsAfter: () => {},
    getLastColumn: () => rows.reduce((m, r) => Math.max(m, r.length), 0),
    appendRow: (r) => { rows.push(r.slice()); },
    setFrozenRows: () => {},
    deleteRows: (start, count) => { rows.splice(start - 1, count); },
    getRange: (r, c, nr = 1, nc = 1) => {
      const slice = () => {
        const out = [];
        for (let i = 0; i < nr; i++) {
          const row = rows[r - 1 + i] || [];
          const vals = [];
          for (let j = 0; j < nc; j++) vals.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]);
          out.push(vals);
        }
        return out;
      };
      return {
        getValues: slice,
        getValue: () => slice()[0][0],
        getDisplayValues: () => slice().map((r2) => r2.map((v) => String(v))),
        setValues: (vals) => vals.forEach((vr, i) => {
          rows[r - 1 + i] = rows[r - 1 + i] || [];
          vr.forEach((v, j) => { rows[r - 1 + i][c - 1 + j] = v; });
        }),
        setValue: (v) => { rows[r - 1] = rows[r - 1] || []; rows[r - 1][c - 1] = v; },
        clearContent: () => {
          for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (rows[r - 1 + i]) rows[r - 1 + i][c - 1 + j] = '';
        }
      };
    }
  };
}

// Formats a Date in an IANA time zone for the Utilities.formatDate patterns the scripts use.
function formatDate(date, tz, pattern) {
  const parts = {};
  new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23'
  }).formatToParts(date).forEach((p) => { parts[p.type] = p.value; });
  const dow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[parts.weekday];
  return pattern
    .replace('yyyy', parts.year).replace('MM', parts.month).replace('dd', parts.day)
    .replace('HH', parts.hour).replace('mm', parts.minute).replace('ss', parts.second)
    .replace(/^u$/, String(dow));
}

// Loads one or more .gs files into a fresh sandbox with mocked services.
// opts.now (ms) freezes the clock; opts.props seeds Script Properties; opts.fetch mocks UrlFetchApp.
// env.lock.free = false simulates another execution holding the script lock; env.mails collects e-mails.
function loadGas(files, opts = {}) {
  const sheets = {};
  const props = Object.assign({}, opts.props || {});
  const logs = [];
  const mails = [];
  const lock = { free: true };
  const cache = {};
  const RealDate = Date;
  let nowMs = opts.now || RealDate.now();
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(nowMs); }
    static now() { return nowMs; }
  }
  const ss = {
    getSheetByName: (n) => sheets[n] || null,
    insertSheet: (n) => (sheets[n] = makeSheet(n))
  };
  const sandbox = {
    Date: FakeDate,
    JSON, Math, Number, String, Object, Array, isNaN, encodeURIComponent,
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    LockService: { getScriptLock: () => ({ tryLock: () => lock.free, releaseLock: () => {} }) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (k in props ? props[k] : null),
        setProperty: (k, v) => { props[k] = String(v); },
        deleteProperty: (k) => { delete props[k]; }
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (cache[k] && cache[k].until > nowMs ? cache[k].v : null),
        put: (k, v, sec) => { cache[k] = { v: String(v), until: nowMs + (sec || 600) * 1000 }; },
        remove: (k) => { delete cache[k]; }
      })
    },
    MailApp: { getRemainingDailyQuota: () => 100, sendEmail: (to, subject, body) => mails.push({ to, subject, body }) },
    Utilities: { formatDate },
    ContentService: { createTextOutput: (m) => ({ getContent: () => m }) },
    Logger: { log: (m) => logs.push(m) },
    UrlFetchApp: opts.fetch || { fetchAll: () => [], fetch: () => ({ error: 'no network in tests' }) },
    XmlService: opts.xml || {}
  };
  vm.createContext(sandbox);
  files.forEach((f) => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'apps_script', f), 'utf8');
    vm.runInContext(src, sandbox, { filename: f });
  });
  return {
    g: sandbox, sheets, props, logs, mails, lock,
    setNow: (ms) => { nowMs = ms; },
    run: (code) => vm.runInContext(code, sandbox)
  };
}

module.exports = { loadGas, makeSheet, formatDate };
