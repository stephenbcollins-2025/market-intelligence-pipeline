# Market Intelligence Pipeline

[![CI](https://github.com/stephenbcollins-2025/market-intelligence-pipeline/actions/workflows/ci.yml/badge.svg)](https://github.com/stephenbcollins-2025/market-intelligence-pipeline/actions/workflows/ci.yml)

**A serverless, security-first data pipeline that turns live futures-market signals and news into unattended pre-session trading briefings, at zero infrastructure cost.**

TradingView pushes indicator state over authenticated webhooks to a Google Apps Script endpoint. A rate-limit-aware poller collects and health-checks seven news feeds. Everything lands in a Google Sheet that works as an auditable datastore. Three times a night, a scheduled AI agent reads the data, runs a documented analysis playbook and pushes a session plan to a phone, with no laptop open and no human in the loop.

> Built and operated by one person for live use on Micro Nasdaq (MNQ) futures. Decision support only: the system has **no broker access** and can't place orders, by design.

---

## Architecture

```mermaid
flowchart LR
  TV["TradingView<br/>Pine Script v6<br/>8 charts"] -- "HTTPS JSON + secret" --> R["Apps Script<br/>webhook receiver"]
  RSS["7 RSS feeds"] -- "polled 1-15 min" --> P["Apps Script<br/>news poller"]
  R --> S[("Google Sheet<br/>datastore + audit log")]
  P --> S
  S -- "read-only" --> A["Scheduled AI agent<br/>12:45 · 4:10 · 7:05 AM CT"]
  A --> M["Push briefing"]
```

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## Highlights

- **Authenticated, validated ingestion.** Shared-secret auth that fails closed, a secret kept in Script Properties (never in code), a type and column allow-list, and the secret stripped before storage. Every rejected request goes to an audit tab. → [SECURITY.md](docs/SECURITY.md)
- **Threat-modeled.** STRIDE analysis covering spoofing, formula injection, prompt injection against the AI agent, and DoS, with controls mapped to NIST CSF 2.0, CIS Controls and OWASP ASVS.
- **Resilient by design.**
  - Exponential back-off on HTTP 429/503 (10 → 20 → 40 → 60 min)
  - Redundant news sources, so the stream stays healthy if any one is fresh
  - Locks never held across network I/O
  - Bounded logs
  - Market-aware polling that stays inside platform quotas
- **Observable.** Per-source health (FRESH / STALE / RATE LIMITED / BACKOFF / ERROR), a heartbeat, a freshness index, and briefings that report feed health before any analysis.
- **Operated like production.** A runbook, zero-downtime redeploys (same URL), and seven blameless incident write-ups with root cause and corrective action. → [INCIDENTS.md](docs/INCIDENTS.md)
- **Tested.** 15 unit tests run the Apps Script code against in-memory service mocks with zero dependencies. CI runs them on every push and also scans for leaked secrets, Sheet IDs and web-app URLs.
- **Domain depth.**
  - Session liquidity mapping (Asia, London, NY midnight open, prior day and week)
  - Market-structure and SMT divergence analysis
  - Risk-first position sizing: `floor($500 / (stop_pts × $2 + costs))`, with copy-trading rules across multiple funded accounts

## Where this applies

| Role family | What this project demonstrates |
|---|---|
| **Cybersecurity / SOC analyst** | Threat modeling (STRIDE), webhook authentication, input validation, audit logging, detection of rejected and anomalous traffic, prompt-injection awareness, incident response and blameless post-mortems |
| **GRC / compliance** | Control design mapped to NIST CSF 2.0, CIS Controls and OWASP ASVS; least privilege (no broker access); secrets management; change management; documented runbooks and incident records |
| **Cloud / DevOps / SRE** | Serverless architecture (Google Apps Script, Workspace APIs), event-driven webhooks, cron scheduling across time zones, quota-aware design, retry/back-off, lock scoping, health checks, CI with GitHub Actions |
| **Automation / AI engineering** | Scheduled AI agents driven by versioned prompt playbooks, structured data contracts, fallbacks when docs are unavailable, guardrails (read-only, analysis-only, data-is-not-instructions) |
| **Data engineering / analytics** | Ingestion pipeline, schema design and migration, de-duplication, freshness filtering, retention policy, an index for tail reads, time-zone-correct sorting on epoch timestamps |
| **Trading / quant support / fintech** | Real-time futures market data, multi-timeframe signal state, session liquidity levels, SMT divergence, news-flow monitoring around economic releases, risk-per-trade sizing, pre-market briefing workflow |
| **Wealth / asset management operations** | Disciplined risk limits, repeatable research process, automated daily market briefings, data quality and audit trail. This mirrors the controls an investment operations or research team runs |

## Tech stack

`Google Apps Script (JavaScript V8)` · `Google Sheets / Workspace APIs` · `TradingView Pine Script v6` · `Webhooks / JSON` · `RSS / Atom (XML)` · `Node.js test runner` · `GitHub Actions` · `Cron (America/Chicago)` · `AI agents (scheduled, tool-using)` · `Mermaid`

## Repository map

```
src/
  apps_script/receiver.gs        webhook endpoint: auth, validation, routing, audit
  apps_script/news_poller.gs     7-source poller: cadence, freshness, de-dup, back-off, health
  pine/section18_snapshot_webhook.pine   indicator module that emits snapshots + events
playbooks/market_read_playbook.md        analysis method the agent follows
automation/scheduled_checks.md           the three nightly scheduled checks
docs/ARCHITECTURE.md · SECURITY.md · RUNBOOK.md · INCIDENTS.md
tests/                                   unit tests + Apps Script mocks
.github/workflows/ci.yml                 tests + secret scan
```

## Quick start

```bash
git clone https://github.com/stephenbcollins-2025/market-intelligence-pipeline.git
cd market-intelligence-pipeline
npm test        # Node 20+, no install step needed
```

Deploying it for real takes a Google account and TradingView alerts: see [docs/RUNBOOK.md](docs/RUNBOOK.md).

## Scope and disclaimer

The private indicator logic (scoring engine, state machine, sizing) is not published. The Pine module here shows only the integration contract. Live endpoints, Sheet IDs and secrets are excluded, and CI blocks them from being committed. Nothing here is financial advice.

---

**Stephen Collins**: cybersecurity and cloud security professional (CompTIA Security+, A+, Google Cybersecurity). Nashville, TN.
[LinkedIn](https://linkedin.com/in/stephen-b-collins) · [GitHub](https://github.com/stephenbcollins-2025)
