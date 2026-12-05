/**
 * Webhook receiver (Google Apps Script web app) — v4.
 * Bound to the pipeline's Google Sheet (Extensions > Apps Script).
 *
 * Receives JSON webhooks from a TradingView indicator and writes (all logs append, newest at the BOTTOM):
 *   Latest    - one row per symbol + timeframe, overwritten on every snapshot (current state)
 *   Snapshots - rolling log of every snapshot, oldest rows trimmed from the top
 *   Events    - indicator state changes (DEVELOPING, CONFIRMED, ENTRY READY, ENDED, FLATTEN)
 *   Debug     - every POST that was NOT written elsewhere, with the reason (wrong secret,
 *               unknown format, legacy plain-text alerts), so nothing is dropped silently
 *
 * Security model (see docs/SECURITY.md):
 *   - Shared-secret authentication on every JSON payload. The secret lives in Script Properties
 *     (WEBHOOK_SECRET), never in source control. If it is unset, every payload is rejected.
 *   - The secret is stripped before anything is written to the Sheet.
 *   - Allow-listed payload types and allow-listed columns: unknown keys are never written.
 *   - Rejected requests are recorded in Debug (bounded, truncated to 300 chars) as an audit trail.
 *   - LockService serialises writes so concurrent webhooks can't interleave rows.
 *   - Read-only data feed. Nothing here talks to a broker or places orders.
 *
 * DEPLOY WITHOUT CHANGING THE URL:
 *   1. Project Settings > Script properties > add WEBHOOK_SECRET (same value as the indicator input).
 *   2. Run testReceiver once. Check Latest, Events and Debug for TEST rows, then delete them.
 *   3. Deploy > Manage deployments > Edit > Version: New version > Deploy.
 *      ("New deployment" creates a new URL and breaks every TradingView alert.)
 */

const TZ = 'America/Chicago';
const MAX_LOG_ROWS = 5000;
const MAX_EVENT_ROWS = 2000;
const MAX_DEBUG_ROWS = 300;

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
const DEBUG_HEADERS = ['received_ct', 'reason', 'body_start'];

function secret_() {
  return PropertiesService.getScriptProperties().getProperty('WEBHOOK_SECRET') || '';
}

function doPost(e) {
  const body = (e && e.postData && e.postData.contents) ? String(e.postData.contents) : '';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return reply_('busy');
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const nowCt = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
    const trimmed = body.replace(/^﻿/, '').trim();

    let data = null;
    if (trimmed.charAt(0) === '{') {
      try { data = JSON.parse(trimmed); } catch (err) { data = null; }
    }

    if (data && (data.type === 'snapshot' || data.type === 'event')) {
      const expected = secret_();
      if (!expected || data.secret !== expected) {
        debug_(ss, nowCt, data.type + ': wrong secret', '[payload withheld]');
        return reply_('unauthorized');
      }
      delete data.secret;
      data.received_ct = nowCt;
      data.bar_close_ct = data.bar_close_ms
        ? Utilities.formatDate(new Date(Number(data.bar_close_ms)), TZ, 'yyyy-MM-dd HH:mm')
        : '';

      if (data.type === 'snapshot') {
        const row = rowFrom_(data, FIELDS);
        upsertLatest_(ss, row);
        appendCapped_(sheet_(ss, 'Snapshots', FIELDS), row, MAX_LOG_ROWS);
      } else {
        appendCapped_(sheet_(ss, 'Events', EVENT_FIELDS), rowFrom_(data, EVENT_FIELDS), MAX_EVENT_ROWS);
      }
      return reply_('ok');
    }

    // Anything else (including legacy plain-text alerts): keep a trace.
    const reason = data ? 'json without type snapshot/event'
      : (trimmed ? 'plain-text alert (events arrive as JSON)' : 'empty body');
    debug_(ss, nowCt, reason, trimmed);
    return reply_('ignored');
  } finally {
    lock.releaseLock();
  }
}

// Open the web app URL in a browser to confirm it is deployed (reveals nothing else).
function doGet() {
  return reply_('receiver v4 is up');
}

// Builds a row from allow-listed fields only. String values that a spreadsheet would treat as a
// formula (=, +, -, @) are prefixed with an apostrophe so they are stored as plain text.
function rowFrom_(data, fields) {
  return fields.map(function (f) {
    const v = data[f];
    if (v === undefined || v === null) return '';
    if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;
    return v;
  });
}

function upsertLatest_(ss, row) {
  const sh = sheet_(ss, 'Latest', FIELDS);
  const last = sh.getLastRow();
  if (last > 1) {
    const keys = sh.getRange(2, 1, last - 1, 2).getDisplayValues();
    for (let i = 0; i < keys.length; i++) {
      if (keys[i][0] === String(row[0]) && keys[i][1] === String(row[1])) {
        sh.getRange(i + 2, 1, 1, row.length).setValues([row]);
        return;
      }
    }
  }
  sh.appendRow(row);
}

// Newest row at the bottom; trims the oldest rows (directly under the header) past the cap.
function appendCapped_(sh, row, maxRows) {
  sh.appendRow(row);
  const extra = sh.getLastRow() - 1 - maxRows;
  if (extra > 0) sh.deleteRows(2, extra);
}

function debug_(ss, nowCt, reason, text) {
  appendCapped_(sheet_(ss, 'Debug', DEBUG_HEADERS), [nowCt, reason, String(text).slice(0, 300)], MAX_DEBUG_ROWS);
}

// Creates the tab if needed. If the tab holds only a header row that differs from `headers`
// (a schema change), the header is replaced. Tabs with data are never rewritten.
function sheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  const last = sh.getLastRow();
  if (last === 0) {
    sh.appendRow(headers);
    sh.setFrozenRows(1);
  } else if (last === 1) {
    const current = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getDisplayValues()[0];
    if (current.join('|') !== headers.join('|')) {
      sh.getRange(1, 1, 1, Math.max(current.length, headers.length)).clearContent();
      sh.getRange(1, 1, 1, headers.length).setValues([headers]);
      sh.setFrozenRows(1);
    }
  }
  return sh;
}

function reply_(msg) {
  return ContentService.createTextOutput(msg);
}

// Run once from the editor: writes a TEST snapshot, a TEST event and a TEST plain-text alert.
// Expect a TEST row in Latest, Snapshots, Events and Debug. Delete them after.
function testReceiver() {
  const now = Date.now();
  const s = secret_();
  const snap = doPost({ postData: { contents: JSON.stringify({
    type: 'snapshot', secret: s, ver: 'v16', sym: 'TEST', tf: '5', bar_close_ms: now,
    close: 21000.25, state: 'S WATCH C' }) } });
  const ev = doPost({ postData: { contents: JSON.stringify({
    type: 'event', secret: s, ver: 'v16', sym: 'TEST', tf: '5', event: 'CONFIRMED', side: 'SHORT',
    grade: 'B', score: 66, edge: -20, close: 21000.25, stop: 21030, stop_pts: 29.75, size: 4,
    playbook: 'LIQUIDITY REVERSAL', bar_close_ms: now }) } });
  const txt = doPost({ postData: { contents: 'LEGACY | SHORT | CONFIRMED | TEST | Close=21000.25' } });
  Logger.log('snapshot: ' + snap.getContent() + ' | event: ' + ev.getContent() + ' | text: ' + txt.getContent());
}
