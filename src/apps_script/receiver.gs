/**
 * Webhook receiver (Google Apps Script web app), v4.3.
 * Bound to the pipeline's Google Sheet (Extensions > Apps Script).
 *
 * Writes (all logs append, newest at the BOTTOM):
 *   Latest    - one row per symbol + timeframe (current state); never overwritten by an OLDER bar
 *   Snapshots - rolling log of every snapshot
 *   Events    - indicator state changes
 *   Debug     - everything that was not written elsewhere, with the reason
 *   Inbox     - messages that arrived while another write held the lock: queued, then drained
 *
 * Security model (docs/SECURITY.md):
 *   - Shared secret on every JSON payload, held in Script Properties. If it is unset, nothing is accepted.
 *   - The secret is removed before a payload is written, queued or summarised.
 *   - Optional URL token for third-party plain-text alerts that cannot carry a JSON secret.
 *   - Allow-listed types and columns, 8 KB body cap, formula strings stored as text.
 *   - Rejected requests are logged without their body, because the body holds whatever secret was tried.
 *
 * Reliability model (docs/INCIDENTS.md, INC-008):
 *   - A busy lock queues the message instead of dropping it; the next write drains the queue.
 *   - Redelivered messages are recognised and ignored for 10 minutes.
 *
 * Nothing here talks to a broker or places orders.
 *
 * DEPLOY WITHOUT CHANGING THE URL: Deploy > Manage deployments > Edit > Version: New version.
 * ("New deployment" creates a new URL and breaks every TradingView alert.)
 */

const TZ = 'America/Chicago';
const VERSION = 'v4.3';
const MAX_LOG_ROWS = 5000;
const MAX_EVENT_ROWS = 2000;
const MAX_DEBUG_ROWS = 2000;
const TRIM_BATCH = 500;          // trim in batches: deleting a row on every append is slow
const DEDUPE_SECONDS = 600;
const MAX_BODY = 8000;
const LOCK_WAIT_MS = 20000;
const TEXT_LOCK_WAIT_MS = 10000;
const INBOX = 'Inbox';
const INBOX_HEADERS = ['queued_ct', 'kind', 'payload_json'];
const INBOX_DRAIN_MAX = 50;      // bounded, so one request never runs long

// The live system appends private indicator columns after these; the published contract stops here.
const FIELDS = [
  'sym', 'tf', 'bar_close_ct', 'received_ct', 'ver', 'close', 'state',
  'long_score', 'long_grade', 'long_state', 'short_score', 'short_grade', 'short_state', 'edge',
  'regime', 'htf', 'guard', 'adx', 'plus_di', 'minus_di', 'atr', 'atr_ratio', 'rsi', 'rvol',
  'liquidity', 'structure', 'displacement', 'playbook', 'entry_time_ok',
  'size', 'risk_usd', 'aplus_fits', 'stop', 'stop_pts', 'stop_wide',
  'model_pnl', 'model_losses', 'model_pos', 'model_qty', 'model_locked',
  'vwap', 'pdh', 'pdl', 'pdc', 'pwh', 'pwl', 'asia_h', 'asia_l', 'london_h', 'london_l',
  'ny_mid_open', 'day_h', 'day_l', 'orb_h', 'orb_l', 'bar_close_ms'
];
const EVENT_FIELDS = [
  'received_ct', 'bar_close_ct', 'sym', 'tf', 'event', 'side', 'grade', 'score', 'edge',
  'close', 'stop', 'stop_pts', 'size', 'playbook', 'bar_close_ms'
];
const DEBUG_HEADERS = ['received_ct', 'reason', 'body_start', 'auth'];
const MS_COL = FIELDS.indexOf('bar_close_ms') + 1;

// ---------- Config: Script Properties, cached so a request costs no property reads ----------

function cfg_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('cfg');
  if (hit) return JSON.parse(hit);
  const p = PropertiesService.getScriptProperties();
  const c = {
    secret: p.getProperty('WEBHOOK_SECRET') || '',
    token: p.getProperty('TEXT_TOKEN') || '',
    requireToken: String(p.getProperty('REQUIRE_TEXT_TOKEN') || 'false').toLowerCase() === 'true'
  };
  // Never cache a missing secret: a newly added one must apply on the very next request.
  if (c.secret) cache.put('cfg', JSON.stringify(c), 600);
  return c;
}

// Run after rotating a secret so the change applies at once. Logs the length, never the value.
function clearConfigCache() {
  CacheService.getScriptCache().remove('cfg');
  const s = PropertiesService.getScriptProperties().getProperty('WEBHOOK_SECRET');
  Logger.log('Config cache cleared. WEBHOOK_SECRET: ' + (s ? 'set (' + s.length + ' characters)' : 'MISSING'));
}

// ---------- Web app ----------

function doPost(e) {
  const raw = (e && e.postData && e.postData.contents) ? String(e.postData.contents) : '';
  const body = raw.replace(/^\uFEFF/, '').trim().slice(0, MAX_BODY);
  const c = cfg_();
  if (!c.secret) {
    debugNoLock_('misconfigured: WEBHOOK_SECRET is empty', '(body withheld)', 'none');
    return reply_('misconfigured');
  }

  let data = null;
  if (body.charAt(0) === '{') {
    try { data = JSON.parse(body); } catch (err) { data = null; }
  }
  if (data && (data.type === 'snapshot' || data.type === 'event')) return handleFeed_(data, c);

  // A cut-short or malformed feed message still contains the secret: log it without its body.
  if (!data && body.charAt(0) === '{') {
    debugNoLock_('json parse failed: ' + raw.length + ' chars', '(body withheld)', 'none');
    return reply_('bad json');
  }

  // Third-party plain-text alerts, JSON of an unknown type, empty bodies.
  const tokenOk = !!c.token && !!(e && e.parameter && e.parameter.k === c.token);
  if (c.requireToken && !tokenOk) {
    noteUntokened_();
    return reply_('ignored');
  }
  const reason = data ? 'json without type snapshot/event' : (body ? 'plain-text alert' : 'empty body');
  const text = data ? '(body withheld)' : body;
  const auth = tokenOk ? 'token' : 'none';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(TEXT_LOCK_WAIT_MS)) {
    if (queue_('text', { reason: reason, body: text, auth: auth })) {
      debugNoLock_('queued: ' + reason, '(in Inbox)', auth);
      return reply_('queued');
    }
    debugNoLock_('busy: plain-text alert dropped', text, auth);
    return reply_('busy');
  }
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    debug_(ss, now_(), reason, text, auth);
    drainInbox_(ss);
    return reply_('ok');
  } finally {
    lock.releaseLock();
  }
}

function handleFeed_(data, c) {
  if (data.secret !== c.secret) {
    debugNoLock_('unauthorized ' + data.type + ': wrong or missing secret', '(body withheld)', 'none');
    return reply_('unauthorized');
  }
  delete data.secret;
  const cache = CacheService.getScriptCache();
  const key = dedupeKey_(data);
  if (cache.get(key)) return reply_('duplicate');   // fast path, no lock
  data.received_ct = now_();
  data.bar_close_ct = data.bar_close_ms
    ? Utilities.formatDate(new Date(Number(data.bar_close_ms)), TZ, 'yyyy-MM-dd HH:mm')
    : '';

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    if (queue_(data.type, data)) {
      debugNoLock_('queued: ' + data.type, summary_(data), 'secret');
      return reply_('queued');
    }
    debugNoLock_('busy: ' + data.type + ' dropped', summary_(data), 'secret');
    return reply_('busy');
  }
  try {
    if (cache.get(key)) return reply_('duplicate');   // checked again inside the lock
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    writeFeed_(ss, data);
    cache.put(key, '1', DEDUPE_SECONDS);
    drainInbox_(ss);
    return reply_('ok');
  } finally {
    lock.releaseLock();
  }
}

// Writes one snapshot or event (secret already removed). The caller holds the lock.
function writeFeed_(ss, data) {
  if (data.type === 'snapshot') {
    const row = rowFrom_(data, FIELDS);
    upsertLatest_(ss, row);
    appendCapped_(sheet_(ss, 'Snapshots', FIELDS), row, MAX_LOG_ROWS);
  } else {
    appendCapped_(sheet_(ss, 'Events', EVENT_FIELDS), rowFrom_(data, EVENT_FIELDS), MAX_EVENT_ROWS);
  }
}

// One key per real message. A redelivered copy has the same key; a new bar or event does not.
function dedupeKey_(d) {
  return [d.type, d.sym, d.tf, d.bar_close_ms, d.event || '', d.side || ''].join('|').slice(0, 240);
}

function summary_(d) {
  return [d.type, d.sym, d.tf, d.bar_close_ms, d.event || '', d.side || '', d.close].join(' | ');
}

// Liveness only: reveals nothing else.
function doGet() { return reply_('receiver ' + VERSION + ' is up'); }

// ---------- Inbox: a write-behind queue for lock contention ----------

// appendRow is atomic, so this needs no lock. Returns false if the message could not be queued.
function queue_(kind, obj) {
  try {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INBOX);
    if (!sh) return false;   // created by setupReceiver; never here, where two requests could race
    const json = JSON.stringify(obj);
    if (json.length > 49000) return false;   // Sheets cell limit is 50,000 characters
    sh.appendRow([now_(), kind, json]);
    return true;
  } catch (err) {
    return false;
  }
}

// Writes up to INBOX_DRAIN_MAX queued messages to their normal tabs. The caller holds the lock.
// Rows appended meanwhile land below the ones read, so deleting the first n never loses them.
function drainInbox_(ss) {
  const sh = ss.getSheetByName(INBOX);
  if (!sh) return 0;
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const n = Math.min(last - 1, INBOX_DRAIN_MAX);
  const rows = sh.getRange(2, 1, n, INBOX_HEADERS.length).getValues();
  const cache = CacheService.getScriptCache();
  let written = 0;
  rows.forEach(function (r) {
    let d;
    try { d = JSON.parse(String(r[2])); } catch (err) {
      debug_(ss, now_(), 'inbox: unreadable row dropped', '(body withheld)', 'none');
      return;
    }
    if (r[1] === 'text') {
      debug_(ss, now_(), d.reason || 'plain-text alert', d.body || '', d.auth || 'none');
      written++;
      return;
    }
    const key = dedupeKey_(d);
    if (cache.get(key)) return;
    writeFeed_(ss, d);
    cache.put(key, '1', DEDUPE_SECONDS);
    written++;
  });
  if (sh.getMaxRows() <= n + 1) sh.insertRowsAfter(sh.getMaxRows(), 100);   // Sheets refuses to delete every free row
  sh.deleteRows(2, n);
  return written;
}

// ---------- Sheet helpers ----------

// Text that starts with = + - @ is stored as text, never evaluated as a formula.
function safe_(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;
  return v;
}

function rowFrom_(data, fields) { return fields.map(function (f) { return safe_(data[f]); }); }

// One row per symbol + timeframe. A late or drained message with an older bar leaves Latest alone.
function upsertLatest_(ss, row) {
  const sh = sheet_(ss, 'Latest', FIELDS);
  const last = sh.getLastRow();
  if (last > 1) {
    const keys = sh.getRange(2, 1, last - 1, 2).getDisplayValues();
    for (let i = 0; i < keys.length; i++) {
      if (keys[i][0] === String(row[0]) && keys[i][1] === String(row[1])) {
        const have = Number(sh.getRange(i + 2, MS_COL).getValue()) || 0;
        const next = Number(row[MS_COL - 1]) || 0;
        if (have && next && next < have) return;
        sh.getRange(i + 2, 1, 1, row.length).setValues([row]);
        return;
      }
    }
  }
  sh.appendRow(row);
}

function appendCapped_(sh, row, maxRows) {
  sh.appendRow(row);
  const over = sh.getLastRow() - 1 - maxRows;
  if (over >= TRIM_BATCH) sh.deleteRows(2, over);
}

function debug_(ss, nowCt, reason, text, auth) {
  appendCapped_(sheet_(ss, 'Debug', DEBUG_HEADERS),
    [nowCt, safe_(reason), safe_(String(text).slice(0, 500)), auth || ''], MAX_DEBUG_ROWS);
}

// For paths that do not hold the lock: one atomic append, no trimming (the next locked write trims).
function debugNoLock_(reason, text, auth) {
  try {
    sheet_(SpreadsheetApp.getActiveSpreadsheet(), 'Debug', DEBUG_HEADERS)
      .appendRow([now_(), safe_(reason), safe_(String(text).slice(0, 500)), auth || '']);
  } catch (err) { /* nothing further a web app can do */ }
}

// Untokened text while REQUIRE_TEXT_TOKEN is on: counted, and noted at most every 10 minutes, so a
// flood of junk cannot fill the audit log.
function noteUntokened_() {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get('untok_n') || 0) + 1;
  cache.put('untok_n', String(n), 21600);
  if (!cache.get('untok_noted')) {
    cache.put('untok_noted', '1', 600);
    cache.put('untok_n', '0', 21600);
    debugNoLock_('untokened: plain-text alerts dropped (' + n + ' since last note)', '(body withheld)', 'none');
  }
}

// Creates the tab if needed and corrects its header row. Data rows are never touched.
function sheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  const cache = CacheService.getScriptCache();
  const flag = 'hdr_' + VERSION + '_' + name;
  if (sh.getLastRow() > 0 && cache.get(flag)) return sh;
  if (sh.getMaxColumns() < headers.length) {
    sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
  }
  const current = sh.getLastRow() ? sh.getRange(1, 1, 1, headers.length).getDisplayValues()[0] : [];
  if (current.join('|') !== headers.join('|')) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.setFrozenRows(1);
  }
  cache.put(flag, '1', 21600);
  return sh;
}

function now_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }
function reply_(msg) { return ContentService.createTextOutput(msg); }

// ---------- Run from the editor ----------

// Run once after the first deploy: creates the Inbox tab the queue needs.
function setupReceiver() {
  const sh = sheet_(SpreadsheetApp.getActiveSpreadsheet(), INBOX, INBOX_HEADERS);
  Logger.log('Inbox ready (' + Math.max(0, sh.getLastRow() - 1) + ' rows waiting).');
}

// Writes everything waiting in the Inbox now.
function drainInboxNow() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) { Logger.log('busy, try again'); return; }
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let total = 0, n;
    do { n = drainInbox_(ss); total += n; } while (n > 0 && total < 1000);
    Logger.log('Wrote ' + total + ' queued message(s).');
  } finally {
    lock.releaseLock();
  }
}

// Smoke test against the live deployment's own code. Expect: ok | duplicate | unauthorized.
// Then delete the TEST rows from Latest, Snapshots and Debug.
function testReceiver() {
  const send = function (secret) {
    return doPost({ parameter: {}, postData: { contents: JSON.stringify({ type: 'snapshot', secret: secret,
      ver: 'TEST', sym: 'TEST', tf: '5', bar_close_ms: 1, close: 21000.25 }) } }).getContent();
  };
  const s = cfg_().secret;
  Logger.log([send(s), send(s), send('wrong')].join(' | '));
}
