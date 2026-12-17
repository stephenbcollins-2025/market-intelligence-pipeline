# Architecture

## Goal

Produce a reliable, unattended pre-session market briefing for an intraday futures trader (Micro Nasdaq, MNQ) and a review after the session, with no laptop open, no manual clicks, no added infrastructure cost and no broker access.

## Data flow

```mermaid
flowchart LR
  subgraph TradingView
    I["Pine Script v6 indicator<br/>(16 charts: three index futures,<br/>1 minute to 4 hours)"]
  end
  subgraph Google Cloud ["Google Workspace (serverless)"]
    R["Apps Script web app<br/>receiver.gs"]
    P["Apps Script time trigger<br/>scheduler + news poller"]
    Q["Inbox queue"]
    S[("Google Sheet<br/>Latest · Snapshots · Events<br/>News · NewsStatus · Debug · Health")]
  end
  F["Public RSS feeds<br/>FinancialJuice · investingLive · Seeking Alpha<br/>CNBC · Google News · Federal Reserve · BBC"]
  C["Scheduled AI agent (4 runs/weekday)<br/>playbook-driven analysis"]
  U["Phone push + chat briefing"]

  I -- "HTTPS POST JSON + shared secret<br/>(snapshot per bar close, events on state change)" --> R
  R -- "validated, allow-listed rows" --> S
  R -. "lock busy" .-> Q
  Q -. "drained by the next write" .-> S
  F -- "HTTP GET, every 1-15 min" --> P
  P -- "fresh, de-duplicated headlines<br/>+ per-source health" --> S
  S -- "market data" --> C
  C -- "plans (one tab)" --> S
  C --> U
```

## Components

| Component | Runs on | Trigger | Responsibility |
|---|---|---|---|
| `src/pine/section18_snapshot_webhook.pine` | TradingView servers | Bar close and indicator state changes | Serialises indicator state, session levels and risk numbers to JSON; one alert per chart carries both snapshots and events |
| `src/apps_script/receiver.gs` | Google Apps Script (web app) | HTTPS POST | Authenticates, validates and routes payloads to `Latest` (upsert), `Snapshots` (append, capped), `Events` (append, capped); everything else to `Debug`; queues to `Inbox` when the lock is busy |
| `src/apps_script/ops_scheduler.gs` | Google Apps Script (time trigger, 1 min) | Clock | Runs background jobs inside a daily runtime budget, isolates failures, checks data freshness, sends alerts |
| `src/apps_script/outcome_scoring.gs` | Library of pure functions | Called by the scheduler | Scores past signals and decides whether a result is more than luck |
| `src/apps_script/news_poller.gs` | Google Apps Script (time trigger, 1 min) | Clock | Market-aware polling of 7 RSS feeds, freshness filter (24 h), de-duplication, per-source health, rate-limit back-off, 72 h retention. In production it runs as a scheduler job; here it is standalone so it can be read and tested alone |
| `Meta` tab formulas | Google Sheets | Recalculation | O(1) "where does each log end" index, so readers never scan thousands of empty grid rows |
| Scheduled checks (`automation/`) | Cloud AI agent, cron `America/Chicago` | 12:45, 4:10, 7:05 AM and 12:10 PM CT, Mon–Fri | Read the Sheet, run the playbook in short form, log the plan, push a briefing |
| Playbook (`playbooks/`) | Prompt/runbook | On demand | Full analysis method: data pull order, field meanings, analysis order, sizing formula, output format |

## Key design decisions

| Decision | Why |
|---|---|
| **Serverless Google Apps Script instead of a VM or container** | Zero cost, zero patching, managed TLS endpoint, built-in Sheets integration; workload is a few hundred small writes an hour |
| **Google Sheet as the datastore** | Human-readable audit trail, no schema migrations for a one-person team, readable by both people and agents through one API |
| **Append-only logs, newest at the bottom, with row caps** | Cheap writes (`appendRow`), predictable trimming from the top, bounded storage |
| **`Meta` index tab** | The Sheets grid reports thousands of empty rows; formulas (`COUNTA` + `ISREF`/`INDIRECT`) give the true last row so readers fetch only the tail |
| **JSON events instead of parsing alert text** | v1 matched on a text prefix and silently dropped every event when the format changed; typed JSON with a schema can't be misrouted (see `docs/INCIDENTS.md`, INC-004) |
| **Network I/O outside the script lock** | The poller downloads feeds first, then locks only for the sheet writes, so webhooks from TradingView never wait behind slow RSS hosts (INC-003) |
| **Market-aware polling cadence** | Every minute during London/NY (00:00–16:00 CT), every 5 min in other open hours, every 15 min while futures are closed. Keeps daily trigger runtime inside the 90 min/day consumer quota |
| **Redundant squawk sources** | The fastest free feed rate-limits Google's shared egress IPs (HTTP 429). Two independent backups keep the headline stream alive; the category is "healthy" if any one source is fresh (INC-005) |
| **Cloud scheduled agent instead of desktop automation** | Desktop screenshot automation needed a human to approve permission prompts at 1 AM. Moving to a cloud agent reading structured data removed the human from the loop |
| **No broker integration, by design** | The system is decision support. It can't place, modify or cancel orders, which removes the highest-impact failure mode entirely |
| **Write-behind queue instead of a longer lock wait** | At the top of the hour up to 16 webhooks land within seconds. Waiting longer only moves the timeout to the sender. `appendRow` is atomic, so a busy request can park its message without the lock and return at once (INC-008) |
| **Never overwrite newer state with older data** | Queued messages are written late by definition, so `Latest` compares bar times before updating |
| **Runtime as a budget** | The documented limit is 90 minutes a day, after which the platform may stop every trigger. It was not enforced on every day that went over, so the system sets its own limits: metering each job and shedding the least important first turns a possible outage into a planned degradation (INC-010) |
| **Receiver and scheduler are separate projects** | They don't share a lock, so a slow background job can't delay a webhook |
| **When to leave this platform** | If the load doubled, or a second person needed it: API Gateway, a queue, a small function and a real database. The contracts and tests here would carry over |

## Data contracts

### Snapshot (TradingView → receiver)
56 allow-listed columns are published here (the live system appends private indicator columns after them). Highlights:

| Group | Fields |
|---|---|
| Identity | `sym`, `tf`, `ver`, `bar_close_ms` (epoch ms, used for sorting), `bar_close_ct` (derived, Central) |
| Signal state | `state`, `long_score/grade/state`, `short_score/grade/state`, `edge`, `playbook`, `entry_time_ok` |
| Regime | `regime`, `htf`, `guard`, `adx`, `plus_di`, `minus_di`, `atr`, `atr_ratio`, `rsi`, `rvol` |
| Market structure | `liquidity` (sweeps), `structure` (CHOCH), `displacement` |
| Risk | `size`, `risk_usd`, `aplus_fits`, `stop`, `stop_pts`, `stop_wide` |
| Session levels | `vwap`, `pdh/pdl/pdc`, `pwh/pwl`, `asia_h/l`, `london_h/l`, `ny_mid_open`, `day_h/l`, `orb_h/l` |

### Event (TradingView → receiver)
`received_ct, bar_close_ct, sym, tf, event, side, grade, score, edge, close, stop, stop_pts, size, playbook, bar_close_ms` where `event` ∈ {DEVELOPING, CONFIRMED, ENTRY READY, SETUP ENDED, FLATTEN TIME}.

### NewsStatus (poller health, one row per source)
`source, category, last_fetch_ct, newest_item_ct, lag_min, http, status, items_in_feed, new_items, note` where `status` ∈ {FRESH, STALE, QUIET, RATE LIMITED, BACKOFF, ERROR}.

## Capacity

| Flow | Volume |
|---|---|
| Snapshots | ~230 rows/hour across 16 charts; capped at 5,000 rows (about a day), with a daily CSV archive in the live system |
| Events | Bursty; capped at 2,000 rows |
| News | ~50–200 rows/day after filtering; 72-hour retention, hard cap 4,000 rows |
| Apps Script trigger runtime | The tightest constraint: 90 min/day on a consumer account. Metered per job, with load shedding at 70, 82 and 87 minutes (INC-010) |
