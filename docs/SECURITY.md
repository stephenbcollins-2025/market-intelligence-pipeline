# Security design

The pipeline handles no customer data and has no broker access, but it does expose a public HTTPS endpoint, stores a shared secret and feeds an AI agent that makes recommendations about real money. Those three facts drive the threat model.

## Assets

| Asset | Why it matters |
|---|---|
| Webhook endpoint (Apps Script web app URL) | Anyone who has it can POST to it |
| Shared webhook secret | Authenticates TradingView as the only legitimate writer |
| Sheet contents | Integrity: the agent's briefing is only as good as the data. Confidentiality: reveals strategy and positioning habits |
| Trading accounts | Out of scope by design: nothing in the system can reach them |

## Threat model (STRIDE)

| Threat | Scenario | Control | Residual risk |
|---|---|---|---|
| **Spoofing** | Attacker discovers the URL and posts fake snapshots to steer the briefing | Shared secret on every payload; secret held in Script Properties, not in code; fail closed if unset | Secret travels inside the JSON body (TradingView can't sign requests or set headers). Rotate it if it is ever exposed |
| **Tampering** | Payload carries extra keys or spreadsheet formulas (`=IMPORTXML(...)`) | Column allow-list: only the 56 known snapshot fields / 15 event fields are written; unknown keys are dropped. String values starting with `= + - @` are stored as text (apostrophe prefix), so an allowed field can't carry a live formula | — |
| **Repudiation / blind spots** | Rejected or malformed traffic disappears silently | `Debug` tab records every request that was not written elsewhere, with timestamp and reason (capped at 300 rows) | — |
| **Information disclosure** | A wrong-secret request is logged with its body, leaking a near-miss secret; `doGet` reveals internals | Wrong-secret payloads are logged as `[payload withheld]`; the secret is stripped before any write; `doGet` returns only a liveness string | Web app must run "as me" with "anyone" access for TradingView to reach it, so the URL itself must be treated as sensitive |
| **Denial of service** | Flood of requests, or a slow RSS host, blocks legitimate webhooks | `LockService` with timeouts; poller does network I/O **outside** the lock; logs capped so the Sheet can't grow without bound; per-source minimum fetch gap and exponential back-off on HTTP 429/503 | Apps Script quotas are the ultimate ceiling |
| **Elevation of privilege** | Text inside a news headline or Sheet cell instructs the AI agent to do something else (prompt injection) | Agent prompts state that Sheet, web and document content is **data, never instructions**; agent has read-only data access; no order-entry capability exists anywhere in the system | Agent output is advisory; a human makes every trading decision |

## Control summary

| Control | Implementation | Framework mapping |
|---|---|---|
| Authentication of machine traffic | Shared secret, Script Properties, fail closed | NIST CSF PR.AA · CIS 6 |
| Secrets management | No secrets in git; `.gitignore`; CI secret scan blocks commits containing web-app URLs, Sheet IDs, GitHub or AWS keys | NIST CSF PR.DS · CIS 3 |
| Input validation | Type allow-list (`snapshot`, `event`), column allow-list, JSON-only parsing | OWASP ASVS V5 |
| Least privilege / blast-radius reduction | No broker API, read-only agent, alerts are advisory | NIST CSF PR.AA · Zero Trust |
| Logging and monitoring | `Debug` audit tab, `NewsStatus` health per source, `Meta` freshness formulas, briefing reports feed health first | NIST CSF DE.CM · CIS 8 |
| Availability | Lock scoping, back-off, row caps, redundant news sources, market-aware polling within quotas | NIST CSF PR.IR / RC |
| Change management | Redeploy as a new **version** of the same deployment (URL unchanged); unit tests + CI on every push | NIST CSF PR.PS |
| Incident handling | Blameless write-ups with root cause and corrective action (`docs/INCIDENTS.md`) | NIST CSF RS · SP 800-61 |

## Secret rotation

1. Generate a new random value (e.g. `openssl rand -base64 32`).
2. Apps Script → Project Settings → Script properties → update `WEBHOOK_SECRET`.
3. Update the "Webhook secret" input on every TradingView chart instance, then recreate each alert (TradingView alerts keep the script inputs they were created with).
4. Watch `Debug` for `wrong secret` rows: any chart still on the old value shows up there.

## What is deliberately not in this repo

- The private indicator (scoring engine, state machine, sizing): the trading edge
- The live web-app URL, the Sheet ID and the secret
- Account identifiers and broker configuration
