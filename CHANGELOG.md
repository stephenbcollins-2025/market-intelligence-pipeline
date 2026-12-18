# Changelog

## 2.0.1 (2026-12-18)

**Changed**
- Documentation updated from 16 charts to 19: the 3-minute charts were retired, and daily charts plus more MYM timeframes were added. Load is still about 230 snapshots an hour, most of them from the three 1-minute charts.

## 2.0.0 (2026-12-17)

**Added**
- Receiver: write-behind Inbox queue for lock contention, replay protection, protection against late messages overwriting newer state, optional URL token for plain-text alerts, 8 KB body cap.
- `ops_scheduler.gs`: runtime budget with tiered load shedding, per-job metering, failure isolation, freshness watchdog, de-duplicated alerting.
- `outcome_scoring.gs`: signal scoring with an explicit `NO DATA` state, and KEEP / CUT / NOT PROVEN verdicts.
- Incident write-ups INC-008 to INC-012. Tests: 15 to 38.

**Changed**
- A missing secret now returns `misconfigured` instead of `unauthorized`; both reject the request.
- Malformed or unknown JSON is logged without its body, because the body can hold the secret.
- The Pine module escapes quotes, backslashes and newlines in JSON strings.
- Documentation updated from 8 charts to 16.

**Corrected**
- Earlier docs called the AI agent read-only. It also writes its plans to one tab. SECURITY.md now states this and its residual risk.

## 1.0.0 (2026-12-05)

- First public edition: receiver v4, news poller v3.3, threat model, runbook, seven incident write-ups.
