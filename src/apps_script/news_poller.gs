/**
 * Chedaverse news poller (Google Apps Script) v3.3
 * Add as a NEW FILE in the same Apps Script project as the snapshot receiver
 * (Extensions > Apps Script > + > Script > name it "News"). The receiver (Code.gs) is untouched,
 * and the web app URL does not change, so no redeploy is needed for this file.
 *
 * The trigger fires every minute; the poll itself runs on a schedule that follows the market
 * (see dueNow_): every minute Mon-Fri 00:00-16:00 CT (London + NY), every 5 minutes in the
 * other open hours, every 15 minutes while futures are closed (Fri 16:00 - Sun 17:00 CT).
 * That keeps daily trigger runtime well inside Apps Script's 90-minute limit for gmail.com accounts.
 * Each poll:
 *   1. Pulls every feed in SOURCES at once, with cache-busting and no-cache headers.
 *   2. Appends new headlines (deduplicated) to the "News" tab, newest rows at the BOTTOM,
 *      matching the Snapshots/Events tabs.
 *   3. Updates the "NewsStatus" tab: one row per source with last fetch, newest headline time,
 *      lag in minutes, HTTP code, and FRESH / STALE / QUIET / ERROR.
 *
 * v3.3: squawk backup. investingLive (formerly ForexLive; 24/7 macro headlines, data prints within
 * seconds) and Seeking Alpha Breaking News (US stocks, tech, earnings) join FinancialJuice in the
 * 'squawk' category. FinancialJuice often answers HTTP 429 to Google's shared servers; the other two
 * keep the squawk category alive while it is backed off. Read all 'squawk' rows together.
 * v3.2: fresh news only. Items published more than MAX_ITEM_AGE_HOURS ago (default 24) are never
 * saved, whatever the feed sends, and once an hour rows older than KEEP_HOURS (default 72, so
 * Monday's read still sees the weekend) are trimmed from the top of the News tab. Duplicate
 * headlines (same source + same title) are skipped. Per-source minimum gap between fetches
 * (FinancialJuice: 3 minutes) so it isn't polled faster than it allows.
 * v3.1: rate-limit back-off. A source that answers HTTP 429 (too many requests) or 503 is skipped
 * for 10 minutes, then 20, 40, up to 60, and resets after its next good fetch. NewsStatus shows
 * RATE LIMITED / BACKOFF with the retry time. (FinancialJuice returned 429 on 2026-12-04.)
 * v3: feeds are fetched BEFORE taking the script lock, so the snapshot receiver (Code.gs) is
 * never kept waiting while news downloads (a waiting receiver makes TradingView time out and
 * drop or resend snapshots). WSJ Markets disabled: its feed stopped updating in January 2025.
 * v2: World Monitor removed (its data needs a paid key). A source that errors or goes stale is
 * flagged in NewsStatus. Set enabled:false (or delete the line) to drop it.
 *
 * SETUP (one time):
 *   1. Paste this file, save.
 *   2. Select testNewsOnce > Run > approve the "connect to an external service" permission.
 *      Check the News and NewsStatus tabs, and the execution log (one line per source).
 *   3. Select installNewsTrigger > Run, once. To stop: run removeNewsTrigger.
 *   Updating from v3.x: paste over the old file, save, run testNewsOnce. The trigger stays as is.
 *
 * Read-only. Nothing here talks to a broker.
 */

const NEWS_TZ = 'America/Chicago';
const NEWS_SHEET = 'News';
const STATUS_SHEET = 'NewsStatus';
const NEWS_MAX_ROWS = 4000;
const NEWS_HEADERS = ['pub_ct', 'source', 'category', 'headline', 'link', 'fetched_ct', 'pub_ms', 'key'];
const STATUS_HEADERS = ['source', 'category', 'last_fetch_ct', 'newest_item_ct', 'lag_min', 'http', 'status', 'items_in_feed', 'new_items', 'note'];
const BACKOFF_PROP = 'NEWS_BACKOFF';          // script property: { sourceName: { until: ms, mins: n } }
const BACKOFF_CODES = [429, 503];
const BACKOFF_FIRST_MIN = 10;
const BACKOFF_MAX_MIN = 60;
const MAX_ITEM_AGE_HOURS = 24;   // never save an item older than this (or with no date)
const KEEP_HOURS = 72;           // News rows older than this are trimmed once an hour
const LAST_FETCH_PROP = 'NEWS_LAST_FETCH';    // script property: { sourceName: ms of last fetch }

// staleMarket / staleOff: minutes before the newest headline counts as STALE
// (market = weekdays 7:00-16:00 CT). null = low-frequency source, never STALE, shown as QUIET.
const SOURCES = [
  { name: 'FinancialJuice', category: 'squawk', enabled: true,
    url: 'https://www.financialjuice.com/feed.ashx?xy=rss', staleMarket: 15, staleOff: 60, minGapMin: 3 },
  // Squawk backup 1: macro / FX / rates / central banks / data prints, staffed 24/7 (covers London).
  { name: 'investingLive', category: 'squawk', enabled: true,
    url: 'https://investinglive.com/feed/', staleMarket: 45, staleOff: 240, minGapMin: 2 },
  // Squawk backup 2: US stocks, tech, earnings, analyst moves (busiest 6:00-16:00 CT).
  { name: 'Seeking Alpha Breaking', category: 'squawk', enabled: true,
    url: 'https://seekingalpha.com/market_currents.xml', staleMarket: 30, staleOff: 480, minGapMin: 2 },
  { name: 'CNBC Top News', category: 'markets', enabled: true,
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114', staleMarket: 60, staleOff: 240 },
  // Disabled: this feed has not published since January 2025 and only returns old articles.
  { name: 'WSJ Markets', category: 'markets', enabled: false,
    url: 'https://feeds.a.dj.com/rss/RSSMarketsMain.xml', staleMarket: 120, staleOff: 480 },
  { name: 'Google News: market movers', category: 'markets', enabled: true,
    url: 'https://news.google.com/rss/search?q=' + encodeURIComponent(
      '(Nasdaq OR "stock futures" OR "Federal Reserve" OR Powell OR tariffs OR Nvidia OR Treasury yields) when:1h') +
      '&hl=en-US&gl=US&ceid=US:en', staleMarket: 30, staleOff: 120 },
  { name: 'Federal Reserve', category: 'policy', enabled: true,
    url: 'https://www.federalreserve.gov/feeds/press_all.xml', staleMarket: null, staleOff: null },
  { name: 'BBC World', category: 'world', enabled: true,
    url: 'https://feeds.bbci.co.uk/news/world/rss.xml', staleMarket: 90, staleOff: 240 }
];

// ---------- Entry point (the trigger calls this every minute) ----------

function pollNews() {
  if (!dueNow_()) return;
  runPoll_();
  if (Number(Utilities.formatDate(new Date(), NEWS_TZ, 'mm')) === 0) pruneOldNews();
}

// Market-aware cadence. Futures closed = Fri 16:00 to Sun 17:00 CT.
function dueNow_() {
  const now = new Date();
  const dow = Number(Utilities.formatDate(now, NEWS_TZ, 'u'));   // 1 = Mon ... 7 = Sun
  const hm = Number(Utilities.formatDate(now, NEWS_TZ, 'HHmm'));
  const min = Number(Utilities.formatDate(now, NEWS_TZ, 'mm'));
  const closed = (dow === 5 && hm >= 1600) || dow === 6 || (dow === 7 && hm < 1700);
  if (closed) return min % 15 === 0;
  if (dow <= 5 && hm < 1600) return true;
  return min % 5 === 0;
}

function runPoll_() {
  const enabled = SOURCES.filter(function (s) { return s.enabled; });
  const nowMs = Date.now();
  const bo = backoff_();
  const lastFetch = props_(LAST_FETCH_PROP);
  const tooSoon = function (s) { return s.minGapMin && lastFetch[s.name] && nowMs - lastFetch[s.name] < s.minGapMin * 60000 - 5000; };
  const active = enabled.filter(function (s) { return !(bo[s.name] && bo[s.name].until > nowMs) && !tooSoon(s); });
  const waiting = enabled.filter(function (s) { return bo[s.name] && bo[s.name].until > nowMs; });
  active.forEach(function (s) { lastFetch[s.name] = nowMs; });
  const requests = active.map(function (s) {
    return {
      url: s.url + (s.url.indexOf('?') >= 0 ? '&' : '?') + '_=' + nowMs,
      muteHttpExceptions: true,
      followRedirects: true,
      headers: {
        'Cache-Control': 'no-cache, no-store, max-age=0',
        'Pragma': 'no-cache',
        'User-Agent': 'Mozilla/5.0 (Chedaverse news poller)'
      }
    };
  });
  // Network first, with no lock held.
  let responses = [];
  if (requests.length) {
    try {
      responses = UrlFetchApp.fetchAll(requests);
    } catch (err) {
      // One bad host can fail the whole batch; fall back to one at a time.
      responses = requests.map(function (r) {
        try { return UrlFetchApp.fetch(r.url, r); } catch (e) { return { error: e }; }
      });
    }
  }
  // Sheet writes under the lock, which is only held for the writes.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;   // receiver busy; the next poll picks these items up
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const nowCt = fmt_(new Date());
    active.forEach(function (src, i) {
      const code = handle_(ss, src, responses[i], nowCt);
      if (BACKOFF_CODES.indexOf(code) >= 0) {
        const prev = bo[src.name];
        const mins = prev ? Math.min(prev.mins * 2, BACKOFF_MAX_MIN) : BACKOFF_FIRST_MIN;
        bo[src.name] = { until: Date.now() + mins * 60000, mins: mins };
        setStatusNote_(ss, src.name, 'RATE LIMITED', 'HTTP ' + code + ': paused ' + mins + ' min, retry after ' + fmt_(new Date(bo[src.name].until)).slice(11, 16), code);
      } else if (code === 200) {
        delete bo[src.name];
      }
    });
    waiting.forEach(function (src) {
      setStatusNote_(ss, src.name, 'BACKOFF', 'paused after HTTP 429/503, retry after ' + fmt_(new Date(bo[src.name].until)).slice(11, 16));
    });
    saveBackoff_(bo);
    PropertiesService.getScriptProperties().setProperty(LAST_FETCH_PROP, JSON.stringify(lastFetch));
  } finally {
    lock.releaseLock();
  }
}

function backoff_() { return props_(BACKOFF_PROP); }

function props_(key) {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(key) || '{}'); }
  catch (err) { return {}; }
}

function saveBackoff_(bo) {
  PropertiesService.getScriptProperties().setProperty(BACKOFF_PROP, JSON.stringify(bo));
}

// Clears all back-offs (run from the editor if you want every source retried now).
function clearNewsBackoff() {
  PropertiesService.getScriptProperties().deleteProperty(BACKOFF_PROP);
  Logger.log('News back-off cleared.');
}

// Updates only the status and note cells of a source's NewsStatus row, keeping its last good data.
function setStatusNote_(ss, name, status, note, http) {
  const sh = newsSheet_(ss, STATUS_SHEET, STATUS_HEADERS);
  const last = sh.getLastRow();
  const statusCol = STATUS_HEADERS.indexOf('status') + 1;
  const noteCol = STATUS_HEADERS.indexOf('note') + 1;
  if (last > 1) {
    const names = sh.getRange(2, 1, last - 1, 1).getDisplayValues();
    for (let i = 0; i < names.length; i++) {
      if (names[i][0] === name) {
        sh.getRange(i + 2, statusCol).setValue(status);
        sh.getRange(i + 2, noteCol).setValue(note);
        if (http) sh.getRange(i + 2, STATUS_HEADERS.indexOf('http') + 1).setValue(http);
        return;
      }
    }
  }
  const row = STATUS_HEADERS.map(function () { return ''; });
  row[0] = name; row[statusCol - 1] = status; row[noteCol - 1] = note;
  sh.appendRow(row);
}

function handle_(ss, src, resp, nowCt) {   // returns the HTTP code (0 = no response)
  if (!resp || resp.error) {
    const msg = resp && resp.error ? String(resp.error.message || resp.error) : 'no response';
    writeStatus_(ss, [src.name, src.category, nowCt, '', '', '', 'ERROR', 0, 0, msg.slice(0, 200)]);
    return 0;
  }
  const http = resp.getResponseCode();
  if (http !== 200) {
    if (BACKOFF_CODES.indexOf(http) < 0) writeStatus_(ss, [src.name, src.category, nowCt, '', '', http, 'ERROR', 0, 0, 'HTTP ' + http]);
    return http;   // 429 / 503: runPoll_ marks it RATE LIMITED and keeps the last good row
  }
  let items;
  try {
    items = parseFeed_(resp.getContentText(), src);
  } catch (err) {
    writeStatus_(ss, [src.name, src.category, nowCt, '', '', http, 'ERROR', 0, 0, ('parse: ' + (err.message || err)).slice(0, 200)]);
    return http;
  }
  const added = appendNew_(ss, src, items, nowCt);
  const newestMs = items.reduce(function (m, it) { return Math.max(m, it.pubMs || 0); }, 0);
  const lag = newestMs ? Math.round((Date.now() - newestMs) / 60000) : '';
  const limit = isMarketHours_() ? src.staleMarket : src.staleOff;
  let status;
  if (limit === null) status = 'QUIET';
  else status = (lag === '' || lag > limit) ? 'STALE' : 'FRESH';
  writeStatus_(ss, [src.name, src.category, nowCt, newestMs ? fmt_(new Date(newestMs)) : '', lag, http, status, items.length, added, '']);
  return http;
}

// ---------- Feed parsing (RSS 2.0 and Atom) ----------

function parseFeed_(xml, src) {
  const root = XmlService.parse(xml).getRootElement();
  const tag = src.name.replace(/[^A-Za-z]/g, '').slice(0, 6).toUpperCase();
  const channel = root.getChild('channel');
  if (channel) {
    return channel.getChildren('item').map(function (el) {
      const title = clean_(el.getChildText('title'));
      const pub = el.getChildText('pubDate') || childByLocal_(el, 'date');
      const guid = el.getChildText('guid') || el.getChildText('link') || title;
      return { title: title, link: el.getChildText('link') || '', pubMs: toMs_(pub), key: tag + '|' + guid };
    });
  }
  // Atom
  const ns = root.getNamespace();
  return root.getChildren('entry', ns).map(function (el) {
    const title = clean_(el.getChildText('title', ns));
    const linkEl = el.getChild('link', ns);
    const link = linkEl && linkEl.getAttribute('href') ? linkEl.getAttribute('href').getValue() : '';
    const pub = el.getChildText('updated', ns) || el.getChildText('published', ns);
    const id = el.getChildText('id', ns) || link || title;
    return { title: title, link: link, pubMs: toMs_(pub), key: tag + '|' + id };
  });
}

// dc:date and similar namespaced children
function childByLocal_(el, local) {
  const kids = el.getChildren();
  for (let i = 0; i < kids.length; i++) if (kids[i].getName() === local) return kids[i].getText();
  return '';
}

// Handles RFC 822 ("Thu, 03 Dec 2026 14:06:05 GMT") and ISO 8601. "2026-11-15 13:05:31" is read as UTC.
function toMs_(s) {
  if (!s) return 0;
  let str = String(s).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(str)) str = str.replace(' ', 'T') + 'Z';
  const ms = new Date(str).getTime();
  return isNaN(ms) ? 0 : ms;
}

// ---------- Sheet helpers ----------

function appendNew_(ss, src, items, nowCt) {
  if (!items.length) return 0;
  const sh = newsSheet_(ss, NEWS_SHEET, NEWS_HEADERS);
  const keyCol = NEWS_HEADERS.indexOf('key') + 1;
  const srcCol = NEWS_HEADERS.indexOf('source') + 1;
  const last = sh.getLastRow();
  const seen = {};
  if (last > 1) {
    const n = Math.min(1500, last - 1);   // recent rows are enough to dedupe
    const block = sh.getRange(last - n + 1, 1, n, NEWS_HEADERS.length).getValues();
    block.forEach(function (r) {
      seen[r[keyCol - 1]] = true;
      seen['T|' + r[srcCol - 1] + '|' + String(r[3]).toLowerCase()] = true;   // same source + same headline
    });
  }
  const minMs = Date.now() - MAX_ITEM_AGE_HOURS * 3600000;
  const fresh = [];
  items
    .filter(function (it) { return it.title && it.pubMs && it.pubMs >= minMs; })   // fresh news only
    .sort(function (a, b) { return a.pubMs - b.pubMs; })   // oldest first, so the newest ends up at the bottom
    .forEach(function (it) {
      const tKey = 'T|' + src.name + '|' + it.title.toLowerCase();
      if (seen[it.key] || seen[tKey]) return;
      seen[it.key] = true; seen[tKey] = true;
      fresh.push([fmt_(new Date(it.pubMs)), src.name, src.category, it.title, it.link, nowCt, it.pubMs, it.key]);
    });
  if (!fresh.length) return 0;
  sh.getRange(sh.getLastRow() + 1, 1, fresh.length, NEWS_HEADERS.length).setValues(fresh);
  const extra = sh.getLastRow() - 1 - NEWS_MAX_ROWS;
  if (extra > 0) sh.deleteRows(2, extra);
  return fresh.length;
}

// Removes rows older than KEEP_HOURS from the top of the News tab (the poller calls this hourly;
// run it from the editor any time). New rows only ever arrive fresh, so old rows sit at the top.
function pruneOldNews() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(NEWS_SHEET);
    if (!sh || sh.getLastRow() < 2) return;
    const msCol = NEWS_HEADERS.indexOf('pub_ms') + 1;
    const vals = sh.getRange(2, msCol, sh.getLastRow() - 1, 1).getValues();
    const cutoff = Date.now() - KEEP_HOURS * 3600000;
    let k = 0;
    while (k < vals.length && Number(vals[k][0] || 0) < cutoff) k++;
    if (k > 0) sh.deleteRows(2, k);
    Logger.log('pruneOldNews: removed ' + k + ' row(s) older than ' + KEEP_HOURS + 'h.');
  } finally {
    lock.releaseLock();
  }
}

function writeStatus_(ss, row) {
  const sh = newsSheet_(ss, STATUS_SHEET, STATUS_HEADERS);
  const last = sh.getLastRow();
  if (last > 1) {
    const names = sh.getRange(2, 1, last - 1, 1).getDisplayValues();
    for (let i = 0; i < names.length; i++) {
      if (names[i][0] === row[0]) { sh.getRange(i + 2, 1, 1, row.length).setValues([row]); return; }
    }
  }
  sh.appendRow(row);
}

function newsSheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) { sh.appendRow(headers); sh.setFrozenRows(1); }
  return sh;
}

function isMarketHours_() {
  const now = new Date();
  const dow = Number(Utilities.formatDate(now, NEWS_TZ, 'u'));   // 1 = Mon ... 7 = Sun
  const hm = Number(Utilities.formatDate(now, NEWS_TZ, 'HHmm'));
  return dow <= 5 && hm >= 700 && hm < 1600;
}

function fmt_(d) { return Utilities.formatDate(d, NEWS_TZ, 'yyyy-MM-dd HH:mm:ss'); }

function clean_(s) { return String(s || '').replace(/^FinancialJuice:\s*/i, '').replace(/\s+/g, ' ').trim(); }

// ---------- Trigger management + test ----------

function installNewsTrigger() {
  removeNewsTrigger();
  ScriptApp.newTrigger('pollNews').timeBased().everyMinutes(1).create();
  Logger.log('pollNews trigger installed (every minute).');
}

function removeNewsTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'pollNews') ScriptApp.deleteTrigger(t);
  });
}

// Run once from the editor: polls everything now (ignores the schedule), then logs one line per source.
function testNewsOnce() {
  runPoll_();
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(STATUS_SHEET);
  if (!sh || sh.getLastRow() < 2) { Logger.log('No status rows written.'); return; }
  sh.getRange(2, 1, sh.getLastRow() - 1, STATUS_HEADERS.length).getDisplayValues().forEach(function (r) {
    Logger.log(r[0] + ' | ' + r[6] + ' | newest ' + (r[3] || 'n/a') + ' | lag ' + (r[4] || 'n/a') +
      ' min | HTTP ' + (r[5] || 'n/a') + ' | items ' + r[7] + ' | new ' + r[8] + (r[9] ? ' | ' + r[9] : ''));
  });
}
