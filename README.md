# Market Intelligence Pipeline: a security case study

[![CI](https://github.com/stephenbcollins-2025/market-intelligence-pipeline/actions/workflows/ci.yml/badge.svg)](https://github.com/stephenbcollins-2025/market-intelligence-pipeline/actions/workflows/ci.yml)

**How I threat-modeled, hardened and operate a serverless webhook pipeline that I run every day: authenticated ingestion, injection defenses, audit logging, rate-limit resilience and blameless incident records.**

The system moves live market signals and news into a Google Sheet that works as an auditable datastore, and a scheduled AI agent reads it three times a night to write a briefing. The data happens to be futures-market data; the security engineering is the point of this repo.

| Security problem | What I built | Where |
|---|---|---|
| Anyone who finds the URL can post data | Shared-secret auth that fails closed; secret kept out of code and stripped before storage | [SECURITY.md](docs/SECURITY.md) |
| Spreadsheet formula injection | Type and column allow-list; values that start with `=`, `+`, `-` or `@` neutralized | [receiver.gs](src/apps_script/receiver.gs) |
| Prompt injection against the AI agent | Read-only agent, no broker or send access, "data is not instructions" guardrail in its playbook | [SECURITY.md](docs/SECURITY.md) |
| Third-party rate limits and outages | Exponential back-off on 429/503, redundant feeds, per-source health states | [news_poller.gs](src/apps_script/news_poller.gs) |
| Knowing when something went wrong | Audit tab for every rejected request, heartbeat, freshness index | [ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Learning from failures | Seven blameless incident write-ups with root cause and corrective action | [INCIDENTS.md](docs/INCIDENTS.md) |

> Decision support only: the system has **no broker access** and can't place orders, by design. Initial version published Dec 2026; development continues in the open.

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
