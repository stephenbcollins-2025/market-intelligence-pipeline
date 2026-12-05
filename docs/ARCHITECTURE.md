# Architecture

## Goal

Produce a reliable, unattended pre-session market briefing for an intraday futures trader (Micro Nasdaq, MNQ) three times a night, with no laptop open, no manual clicks, no paid data feeds and no broker access.

## Data flow

```mermaid
flowchart LR
  subgraph TradingView
    I["Pine Script v6 indicator<br/>(8 charts: MNQ + MES on 5m/30m/1H/4H,<br/>plus a 40-tick range chart)"]
  end
  subgraph Google Cloud ["Google Workspace (serverless)"]
    R["Apps Script web app<br/>receiver.gs"]
    P["Apps Script time trigger<br/>news_poller.gs"]
    S[("Google Sheet<br/>Latest · Snapshots · Events<br/>News · NewsStatus · Debug · Meta")]
  end
  F["Public RSS feeds<br/>FinancialJuice · investingLive · Seeking Alpha<br/>CNBC · Google News · Federal Reserve · BBC"]
  C["Scheduled AI agent (3 runs/night)<br/>playbook-driven analysis"]
  U["Phone push + chat briefing"]

  I -- "HTTPS POST JSON + shared secret<br/>(snapshot every 5 min, events on state change)" --> R
  R -- "validated, allow-listed rows" --> S
  F -- "HTTP GET, every 1-15 min" --> P
  P -- "fresh, de-duplicated headlines<br/>+ per-source health" --> S
  S -- "read-only (Sheets API)" --> C
  C --> U
```

## Components

| Component | Runs on | Trigger | Responsibility |
|---|---|---|---|
| `src/pine/section18_snapshot_webhook.pine` | TradingView servers | Bar close (every 5 min) and indicator state changes | Serialises indicator state, session levels and risk numbers to JSON; one alert per chart carries both snapshots and events |
| `src/apps_script/receiver.gs` | Google Apps Script (web app) | HTTPS POST | Authenticates, validates and routes payloads to `Latest` (upsert), `Snapshots` (append, capped), `Events` (append, capped); everything else to `Debug` |
| `src/apps_script/news_poller.gs` | Google Apps Script (time trigger, 1 min) | Clock | Market-aware polling of 7 RSS feeds, freshness filter (24 h), de-duplication, per-source health, rate-limit back-off, 72 h retention |
| `Meta` tab formulas | Google Sheets | Recalculation | O(1) "where does each log end" index, so readers never scan thousands of empty grid rows |
| Scheduled checks (`automation/`) | Cloud AI agent, cron `America/Chicago` | 12:45, 4:10, 7:05 AM CT, Mon–Fri | Read the Sheet, run the playbook in short form, push a briefing |
| Playbook (`playbooks/`) | Prompt/runbook | On demand | Full analysis method: data pull order, field meanings, analysis order, sizing formula, output format |

## Key design decisions

| Decision | Why |
|---|---|
| **Serverless Google Apps Script instead of a VM or container** | Zero cost, zero patching, managed TLS endpoint, built-in Sheets integration; workload is ~400 small writes an hour |
| **Google Sheet as the datastore** | Human-readable audit trail, no schema migrations for a one-person team, readable by both people and agents through one API |
| **Append-only logs, newest at the bottom, with row caps** | Cheap writes (`appendRow`), predictable trimming from the top, bounded storage |
| **`Meta` index tab** | The Sheets grid reports thousands of empty rows; formulas (`COUNTA` + `ISREF`/`INDIRECT`) give the true last row so readers fetch only the tail |
| **JSON events instead of parsing alert text** | v1 matched on a text prefix and silently dropped every event when the format changed; typed JSON with a schema can't be misrouted (see `docs/INCIDENTS.md`, INC-004) |
| **Network I/O outside the script lock** | The poller downloads feeds first, then locks only for the sheet writes, so webhooks from TradingView never wait behind slow RSS hosts (INC-003) |
| **Market-aware polling cadence** | Every minute during London/NY (00:00–16:00 CT), every 5 min in other open hours, every 15 min while futures are closed. Keeps daily trigger runtime inside the 90 min/day consumer quota |
| **Redundant squawk sources** | The fastest free feed rate-limits Google's shared egress IPs (HTTP 429). Two independent backups keep the headline stream alive; the category is "healthy" if any one source is fresh (INC-005) |
| **Cloud scheduled agent instead of desktop automation** | Desktop screenshot automation needed a human to approve permission prompts at 1 AM. Moving to a cloud agent reading structured data removed the human from the loop |
| **No broker integration, by design** | The system is decision support. It can't place, modify or cancel orders, which removes the highest-impact failure mode entirely |

## Data contracts

### Snapshot (TradingView → receiver)
56 allow-listed columns. Highlights:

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
| Snapshots | ~30 rows/hour across 8 charts; capped at 5,000 rows (~7 trading days) |
| Events | Bursty; capped at 2,000 rows |
| News | ~50–200 rows/day after filtering; 72-hour retention, hard cap 4,000 rows |
| Apps Script trigger runtime | Well under the 90 min/day consumer quota thanks to the market-aware cadence |
