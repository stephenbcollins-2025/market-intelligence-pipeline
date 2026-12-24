# Market Intelligence Pipeline: a security case study

[![CI](https://github.com/stephenbcollins-2025/market-intelligence-pipeline/actions/workflows/ci.yml/badge.svg)](https://github.com/stephenbcollins-2025/market-intelligence-pipeline/actions/workflows/ci.yml)

**How I threat-modeled, hardened and operate a serverless webhook pipeline that I use every trading day.**

Nineteen live charts post market data to an authenticated endpoint. A scheduler polls news, watches data freshness and scores past signals. A scheduled AI agent reads the result and writes a briefing. The data happens to be futures-market data; the security and operations engineering is the point of this repo.

| | |
|---|---|
| **Load** | 19 chart feeds (1 minute to 1 day), about 230 snapshots an hour, arriving in bursts at each bar close |
| **Reliability** | On Dec 17, 2026 (through 2 PM CT): 61 messages hit a busy lock, 61 queued, **0 dropped** |
| **Cost** | $0 infrastructure, designed around a 90-minute daily compute quota |
| **Quality** | 38 unit tests, CI secret scan, 12 blameless incident write-ups |

> Decision support only. The system has **no broker access** and can't place orders, by design.

## Problems and controls

| Problem | What I built | Where |
|---|---|---|
| Anyone who finds the URL can post data | Shared-secret auth that fails closed; the secret is stripped before anything is stored, queued or logged | [receiver.gs](src/apps_script/receiver.gs) |
| Spreadsheet formula injection | Type and column allow-list; values starting with `=`, `+`, `-` or `@` stored as text | [receiver.gs](src/apps_script/receiver.gs) |
| Prompt injection against the AI agent | No broker or messaging tools, "data is not instructions" rule, human makes every decision | [SECURITY.md](docs/SECURITY.md) |
| Bursts of webhooks lose data | Write-behind queue, replay protection, stale-write protection | [receiver.gs](src/apps_script/receiver.gs) |
| A hard daily compute quota | Per-job runtime meter and tiered load shedding; the watchdog is never shed | [ops_scheduler.gs](src/apps_script/ops_scheduler.gs) |
| "Up" does not mean "working" | Freshness checks per chart, one e-mail per problem, recovery notice | [ops_scheduler.gs](src/apps_script/ops_scheduler.gs) |
| Third-party rate limits and outages | Exponential back-off on 429/503, redundant feeds, per-source health | [news_poller.gs](src/apps_script/news_poller.gs) |
| Missing data mistaken for a result | Explicit `NO DATA` state; verdicts need a sample size and a margin | [outcome_scoring.gs](src/apps_script/outcome_scoring.gs) |

## Architecture

```mermaid
flowchart LR
  TV["TradingView<br/>19 charts"] -- "HTTPS JSON + secret" --> R["Webhook receiver"]
  R --> S[("Google Sheet<br/>datastore + audit log")]
  R -. "lock busy" .-> Q["Inbox queue"]
  Q -. "next write drains" .-> S
  F["7 news feeds"] --> O["Scheduler<br/>news · watchdog · scoring"]
  O <--> S
  O -- "one e-mail per problem" --> H["Operator"]
  S --> A["Scheduled AI agent<br/>4 runs per weekday"]
  A -- "briefing" --> H
```

Design decisions and trade-offs: [ARCHITECTURE.md](docs/ARCHITECTURE.md)

## Start here

| If you have | Read |
|---|---|
| 2 minutes | The table above |
| 5 minutes | [INCIDENTS.md](docs/INCIDENTS.md), especially INC-008 to INC-010: what broke, why, and what changed |
| 10 minutes | [SECURITY.md](docs/SECURITY.md): STRIDE threat model with residual risks, mapped to NIST CSF 2.0, CIS Controls and OWASP ASVS |
| A terminal | `git clone` this repo and run `npm test` (Node 20+, nothing to install) |

## Repository map

```
src/apps_script/
  receiver.gs           webhook endpoint: auth, validation, queue, replay protection, audit
  ops_scheduler.gs      job scheduler: runtime budget, failure isolation, watchdog, alerting
  outcome_scoring.gs    pure functions: signal scoring and statistical verdicts
  news_poller.gs        7-source poller: cadence, freshness, de-duplication, back-off
src/pine/               TradingView module that emits the JSON (data contract only)
docs/                   ARCHITECTURE · SECURITY · RUNBOOK · INCIDENTS
playbooks/, automation/ the method and schedule the AI agent follows
tests/                  38 tests against in-memory mocks of the Apps Script services
```

**Stack:** Google Apps Script (JavaScript) · Google Sheets · TradingView Pine Script v6 · webhooks / JSON · RSS · Node.js test runner · GitHub Actions

## What is not here

This is a published edition of a private system. The trading strategy (scoring engine, entry rules, position sizing), live URLs, Sheet IDs, secrets and account details are excluded, and CI blocks the known secret and ID patterns. `ops_scheduler.gs` and `outcome_scoring.gs` are condensed from larger production files so they can be read and tested on their own. Changes are listed in [CHANGELOG.md](CHANGELOG.md). Nothing here is financial advice.

---

**Stephen Collins** · security educator and customer success professional · CompTIA Security+, A+ · Nashville, TN
[LinkedIn](https://linkedin.com/in/stephen-b-collins) · [GitHub](https://github.com/stephenbcollins-2025)
