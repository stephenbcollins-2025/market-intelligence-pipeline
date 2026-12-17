/**
 * Outcome scoring: did a signal work, and is the result more than luck?
 *
 * Pure functions with no Google services, so every rule can be unit-tested. The same two ideas apply to
 * scoring any alert: never turn missing data into a result, and never act on a small sample.
 */

const SCORE_WINDOW_MIN = 60;
const SCORE_GIVE_UP_MIN = 120;
const MIN_SAMPLE = 30;

/**
 * Scores one signal against the bars that followed it.
 *   signal: { ms, side: 'LONG' | 'SHORT', entry, stop, target }
 *   bars:   [{ ms, high, low, close }] in any order
 * Returns { status, firstHit, mfe, mae, r }.
 *   status PENDING: the window is still open. NO DATA: no bars ever arrived (never scored as zero).
 *   A bar that touches both stop and target counts as STOP: the order inside a bar is unknown.
 */
function scoreSignal_(signal, bars, nowMs) {
  const dir = signal.side === 'LONG' ? 1 : -1;
  const risk = Math.abs(signal.entry - signal.stop);
  const ageMin = (nowMs - signal.ms) / 60000;
  const path = bars
    .filter(function (b) { return b.ms > signal.ms && b.ms <= signal.ms + SCORE_WINDOW_MIN * 60000; })
    .sort(function (a, b) { return a.ms - b.ms; });
  if (!path.length) {
    return { status: ageMin > SCORE_GIVE_UP_MIN ? 'NO DATA' : 'PENDING', firstHit: '', mfe: '', mae: '', r: '' };
  }
  let mfe = 0, mae = 0, firstHit = 'NONE';
  path.forEach(function (b) {
    mfe = Math.max(mfe, dir > 0 ? b.high - signal.entry : signal.entry - b.low);
    mae = Math.max(mae, dir > 0 ? signal.entry - b.low : b.high - signal.entry);
    if (firstHit !== 'NONE') return;
    if (dir > 0 ? b.low <= signal.stop : b.high >= signal.stop) firstHit = 'STOP';
    else if (dir > 0 ? b.high >= signal.target : b.low <= signal.target) firstHit = 'TARGET';
  });
  const last = path[path.length - 1].close;
  return {
    status: ageMin >= SCORE_WINDOW_MIN + 5 ? 'FINAL' : 'PENDING',
    firstHit: firstHit, mfe: mfe, mae: mae,
    r: risk ? Math.round(dir * (last - signal.entry) / risk * 100) / 100 : ''
  };
}

/**
 * Verdict on a group of results (in R, multiples of the amount risked).
 * KEEP or CUT only when the average is more than 1.64 standard errors from zero (about 95% one-sided,
 * normal approximation). Testing many groups this way still produces some false positives.
 */
function verdict_(rs) {
  const n = rs.length;
  if (n < MIN_SAMPLE) return 'SMALL SAMPLE';
  const avg = rs.reduce(function (s, x) { return s + x; }, 0) / n;
  const sd = Math.sqrt(rs.reduce(function (s, x) { return s + (x - avg) * (x - avg); }, 0) / (n - 1));
  const margin = 1.64 * sd / Math.sqrt(n);
  return avg - margin > 0 ? 'KEEP' : avg + margin < 0 ? 'CUT' : 'NOT PROVEN';
}

/**
 * Where a scoring run must start reading: before the last GOOD run, not a fixed number of rows back.
 * A fixed look-back lost a session's results after a pause (INC-010).
 */
function lookbackStartMs_(lastGoodRunMs, nowMs) {
  const overlap = 4 * 3600000;
  return lastGoodRunMs ? lastGoodRunMs - overlap : nowMs - 24 * 3600000;
}
