# Incident log (blameless)

Real problems hit while building and running the pipeline, written up the way an SRE or SOC team would. Each one changed the design.

---

### INC-001: Unattended checks blocked on human approval
**Impact:** The 1 AM, 4 AM and 7 AM briefings were supposed to run unattended but stalled every night waiting for someone to click "Allow" on a desktop permission prompt.
**Root cause:** The first design drove the trading platform UI with screenshots on a local machine; every session required interactive consent.
**Fix:** Re-architected to push structured data (TradingView webhooks → Sheet) and run the analysis as a cloud scheduled agent with read-only API access. No desktop, no prompts.
**Lesson:** If a job must run unattended, design out the human-in-the-loop step instead of trying to automate the click.

### INC-002: Readers fetched thousands of empty rows; one formula reported a missing tab as "1 row"
**Impact:** The agent's reads were slow and occasionally pointed at the wrong range.
**Root cause:** The Sheets grid row count (thousands) is not the data's last row. A first `COUNTA()` index returned 1 (an error value counted as a cell) when a tab did not exist yet.
**Fix:** `Meta` tab with `=IF(ISREF(INDIRECT("Tab!A1")), COUNTA(INDIRECT("Tab!A:A")), 0)` for each log; readers fetch only the tail. Later hardened to count two columns so one blank cell can't undercount.
**Lesson:** Build an explicit index rather than trusting container metadata.

### INC-003: News poller held the script lock during network calls
**Impact:** Risk of TradingView webhooks timing out (and being dropped or resent) while the poller waited on slow RSS hosts.
**Root cause:** `LockService` lock taken before `UrlFetchApp.fetchAll()`.
**Fix:** Fetch first with no lock; take the lock only for sheet writes; `tryLock(20000)` and skip the cycle if the receiver is busy.
**Lesson:** Keep critical sections to the shared-state mutation only. Never hold a lock across I/O to a third party.

### INC-004: Events tab stayed empty for days
**Impact:** Signal state changes (CONFIRMED, ENTRY READY…) never reached the briefing; the agent reported "no signals" when the truth was "no data".
**Root cause:** v1 identified events by matching a text prefix on the indicator's human-readable alerts. The alert text format didn't match the prefix, so every event fell through silently.
**Fix:** Events now sent as typed JSON with the shared secret and an explicit `type: "event"`; receiver v4 routes by type and writes anything unrecognised to a new `Debug` tab. Playbook rule: an empty Events tab is reported as "feed: no rows received", never as "no signals".
**Lesson:** Use structured contracts, and make the failure path visible. Silent drops are worse than errors.

### INC-005: Primary headline feed rate-limited (HTTP 429)
**Impact:** The fastest free news source was unavailable most of the night.
**Root cause:** The provider rate-limits by source IP; Apps Script egress is Google's shared IP pool used by many other scripts.
**Fix:** Per-source minimum fetch gap, exponential back-off (10 → 20 → 40 → 60 min) with retry time shown in `NewsStatus`, and two independent backup sources in the same category. The category is healthy if any source is fresh.
**Lesson:** You can't fix a shared-IP reputation problem client-side; design for redundancy and degrade gracefully.

### INC-006: Stale 2025 headlines in a 2026 briefing
**Impact:** Old Fed headlines appeared as if current.
**Root cause:** One publisher's feed had stopped updating in January 2025 but still served its last items with HTTP 200.
**Fix:** Disabled that feed; added a hard freshness filter (items older than 24 h, or undated, are never saved), title-level de-duplication and 72-hour retention pruning.
**Lesson:** HTTP 200 is not a health check. Monitor content freshness, not just availability.

### INC-007: Schema change broke an existing tab header
**Impact:** After upgrading the event schema from 2 to 15 columns, the old header would have mislabelled every new row.
**Root cause:** Header was only written when a tab was created.
**Fix:** `sheet_()` now migrates a header-only tab to the new header automatically; tabs that already hold data are never rewritten. Covered by a unit test.
**Lesson:** Schema migrations need a defined path, even for a spreadsheet.
