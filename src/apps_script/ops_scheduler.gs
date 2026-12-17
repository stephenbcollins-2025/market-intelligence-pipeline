/**
 * Operations scheduler and watchdog (standalone Google Apps Script project).
 *
 * One time trigger (opsTick, every minute) runs every background job. It exists because the documented
 * limit for a personal Google account is 90 minutes of trigger runtime a day. Past that, Google may stop
 * every trigger until the quota resets. Enforcement has been uneven in practice, which is a reason to
 * stay under it, not to rely on it. So this file treats runtime as a budget:
 *   - meters every job's milliseconds per day,
 *   - sheds load in tiers, least important first, and says in the Health tab what is paused,
 *   - isolates failures, so one broken job is recorded and never stops the others.
 *
 * The watchdog checks data FRESHNESS, not just uptime, and sends one e-mail per problem.
 *
 * Job bodies are registered in JOBS. The live system registers more of them (news, zones, imports,
 * archive); this edition ships the scheduler, the watchdog and the hooks.
 * Runs as its own project, so it never competes with the receiver for the script lock.
 * Read-only towards the market: nothing here talks to a broker.
 */

const OPS_TZ = 'America/Chicago';
const OPS_VERSION = 'ops v1.7';

// Of the 90 minutes a day: where each class of job stops.
const BUDGET = { soft: 70, hard: 82, critical: 87 };

// How old (minutes) the newest bar of each chart may be. optional = shown in Health, never alerts.
const EXPECTED_CHARTS = [
  { sym: 'MNQ1!', tf: '1', maxMin: 5 }, { sym: 'MNQ1!', tf: '5', maxMin: 12 },
  { sym: 'MNQ1!', tf: '60', maxMin: 75 }, { sym: 'MNQ1!', tf: '240', maxMin: 250 },
  { sym: 'MES1!', tf: '1', maxMin: 5 }, { sym: 'MES1!', tf: '5', maxMin: 12 },
  { sym: 'MYM1!', tf: '5', maxMin: 12, optional: true }
];

// stopAt: the job is skipped once today's runtime passes this many minutes (null = never skipped).
const JOBS = [
  { name: 'watchdog', stopAt: null, due: function (c) { return c.closed ? c.min % 30 === 5 : c.min % 10 === 0; },
    run: function (c, used) { watchdog_(c, used); } }
  // { name: 'outcomes', stopAt: BUDGET.critical, due: (c) => c.open && c.min === 7, run: runOutcomes_ },
  // { name: 'calendar actuals', stopAt: BUDGET.hard, due: (c) => c.open && c.min % 10 === 2, run: matchActuals_ },
];

function opsTick() {
  const t0 = Date.now();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;   // the previous tick is still running
  try {
    const c = clock_(new Date(t0));
    const used = runtimeUsedMin_();
    JOBS.forEach(function (j) {
      if (j.stopAt !== null && used > j.stopAt) return;
      if (j.due(c)) safeRun_(j.name, function () { j.run(c, used); });
    });
  } finally {
    addRuntime_(Date.now() - t0);
    lock.releaseLock();
  }
}

// Runs one job. A failure is recorded and swallowed; a later clean run marks it resolved.
function safeRun_(name, fn) {
  const t0 = Date.now();
  const err = props_('LAST_ERROR');
  try {
    fn();
    if (err.job === name && !err.resolved) saveProp_('LAST_ERROR', Object.assign(err, { resolved: fmt_(new Date()) }));
  } catch (e) {
    saveProp_('LAST_ERROR', { job: name, at: fmt_(new Date()), message: String(e && e.message || e).slice(0, 300) });
  }
  const m = props_('JOB_MS');
  const today = day_(new Date());
  const t = m.day === today ? m : { day: today, ms: {}, n: {} };
  t.ms[name] = (t.ms[name] || 0) + (Date.now() - t0);
  t.n[name] = (t.n[name] || 0) + 1;
  saveProp_('JOB_MS', t);
}

// ---------- Runtime budget ----------

function runtimeUsedMin_() {
  const r = props_('RUNTIME');
  return r.day === day_(new Date()) ? (r.ms || 0) / 60000 : 0;
}

function addRuntime_(ms) {
  const r = props_('RUNTIME');
  const today = day_(new Date());
  saveProp_('RUNTIME', { day: today, ms: (r.day === today ? r.ms || 0 : 0) + ms });
}

// Shown in Health, so a tab that stopped updating is never a mystery.
function pausedJobs_(used) {
  return JOBS.filter(function (j) { return j.stopAt !== null && used > j.stopAt; }).map(function (j) { return j.name; });
}

// ---------- Market clock (Central time) ----------

function clock_(d) {
  const dow = Number(Utilities.formatDate(d, OPS_TZ, 'u'));   // 1 = Mon ... 7 = Sun
  const hm = Number(Utilities.formatDate(d, OPS_TZ, 'HHmm'));
  const closed = (dow === 5 && hm >= 1600) || dow === 6 || (dow === 7 && hm < 1700);
  const halt = !closed && hm >= 1600 && hm < 1700;   // daily maintenance break
  return { dow: dow, hm: hm, min: hm % 100, closed: closed, halt: halt, open: !closed && !halt, ms: d.getTime() };
}

// ---------- Watchdog ----------

// Status of one chart. After the 17:00 reopen a 4-hour chart has no new bar until 21:00, so a bar from
// before the reopen is WAITING until reopen + timeframe + limit, not STALE (INC-011).
function chartStatus_(x, lastBarMs, c) {
  if (!lastBarMs) return 'MISSING';
  if (!c.open) return 'MARKET CLOSED';
  const sinceOpen = c.hm >= 1700 ? (Math.floor(c.hm / 100) - 17) * 60 + c.min : -1;
  if (sinceOpen >= 0) {
    const reopenMs = c.ms - sinceOpen * 60000 - (c.ms % 60000);
    if (lastBarMs <= reopenMs && sinceOpen < Number(x.tf) + x.maxMin) return 'WAITING FIRST BAR';
  }
  return (c.ms - lastBarMs) / 60000 > x.maxMin ? 'STALE' : 'OK';
}

function watchdog_(c, used) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const latest = ss.getSheetByName('Latest');
  const newest = {};
  if (latest && latest.getLastRow() > 1) {
    const h = latest.getRange(1, 1, 1, latest.getLastColumn()).getValues()[0].map(String);
    const msCol = h.indexOf('bar_close_ms');
    latest.getRange(2, 1, latest.getLastRow() - 1, h.length).getValues().forEach(function (r) {
      newest[r[0] + '|' + r[1]] = Number(r[msCol]) || 0;
    });
  }
  const stale = [];
  const charts = EXPECTED_CHARTS.map(function (x) {
    const ms = newest[x.sym + '|' + x.tf] || 0;
    const status = chartStatus_(x, ms, c);
    if (!x.optional && c.open && (status === 'STALE' || status === 'MISSING')) stale.push(x.sym + ' ' + x.tf + 'm');
    return [x.sym, x.tf, ms ? Math.round((c.ms - ms) / 60000) : '', x.maxMin, status + (x.optional ? ' (optional)' : '')];
  });

  const recent = recentDebug_(ss, c.ms - 3600000);
  const inbox = ss.getSheetByName('Inbox');
  const waiting = inbox ? Math.max(0, inbox.getLastRow() - 1) : 0;

  // Issue text carries no changing numbers: it is also the key that de-duplicates e-mails (INC-011).
  const issues = [];
  if (stale.length) issues.push('No new bars: ' + stale.join(', '));
  if (recent.busy) issues.push('Receiver dropped messages in the last hour');
  if (recent.unauthorized) issues.push('A request with a wrong secret arrived in the last hour. If it was not you, rotate WEBHOOK_SECRET');
  if (recent.misconfigured) issues.push('Receiver has no WEBHOOK_SECRET');
  if (waiting > 20) issues.push('Messages are stuck in the receiver Inbox');

  const paused = pausedJobs_(used);
  const err = props_('LAST_ERROR');
  const rows = [
    ['Updated (CT)', fmt_(new Date(c.ms)), '', '', ''],
    ['Overall', issues.length ? 'ALERT' : 'OK', '', '', ''],
    ['Trigger runtime today (min of 90)', Math.round(used * 10) / 10, '', '', ''],
    ['Paused by budget', paused.length ? paused.join(', ') : 'none', '', '', ''],
    ['Last job error', err.job ? err.job + ': ' + (err.resolved ? 'resolved' : err.message) : '', '', '', ''],
    ['Version', OPS_VERSION, '', '', ''],
    ['sym', 'tf', 'age_min', 'limit_min', 'status']
  ].concat(charts);
  const sh = ss.getSheetByName('Health') || ss.insertSheet('Health');

  // Alert BEFORE drawing the tab: a display bug must never silence the alarm (INC-009).
  alert_(issues, c.ms);
  sh.getRange(1, 1, rows.length, 5).setValues(rows);
}

function recentDebug_(ss, sinceMs) {
  const out = { busy: 0, unauthorized: 0, misconfigured: 0 };
  const sh = ss.getSheetByName('Debug');
  if (!sh || sh.getLastRow() < 2) return out;
  const since = fmt_(new Date(sinceMs));
  const n = Math.min(500, sh.getLastRow() - 1);
  sh.getRange(sh.getLastRow() - n + 1, 1, n, 2).getDisplayValues().forEach(function (r) {
    if (r[0] < since) return;   // yyyy-MM-dd HH:mm:ss sorts as text
    Object.keys(out).forEach(function (k) { if (r[1].indexOf(k) === 0) out[k]++; });
  });
  return out;
}

// One e-mail per problem, repeated every 30 minutes at most three times, then one when it clears.
function alert_(issues, nowMs) {
  const to = PropertiesService.getScriptProperties().getProperty('ALERT_EMAIL');
  if (!to) return;
  const sent = props_('ALERTED');
  const key = issues.join('|');
  if (!key) {
    if (sent.key) { mail_(to, '[pipeline] recovered', 'Every check passes again.'); saveProp_('ALERTED', {}); }
    return;
  }
  const same = sent.key === key;
  if (same && (sent.n >= 3 || nowMs - sent.ms < 30 * 60000)) return;
  mail_(to, '[pipeline] ' + issues[0], '- ' + issues.join('\n- '));
  saveProp_('ALERTED', { key: key, ms: nowMs, n: same ? sent.n + 1 : 1 });
}

function mail_(to, subject, body) {
  if (MailApp.getRemainingDailyQuota() > 5) MailApp.sendEmail(to, subject, body);
}

// ---------- Helpers ----------

function props_(key) {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(key) || '{}'); }
  catch (err) { return {}; }
}
function saveProp_(key, obj) { PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(obj)); }
function fmt_(d) { return Utilities.formatDate(d, OPS_TZ, 'yyyy-MM-dd HH:mm:ss'); }
function day_(d) { return Utilities.formatDate(d, OPS_TZ, 'yyyy-MM-dd'); }

function installOpsTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'opsTick') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('opsTick').timeBased().everyMinutes(1).create();
}
