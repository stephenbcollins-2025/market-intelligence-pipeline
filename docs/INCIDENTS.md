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

### INC-008: Webhooks dropped at busy bar closes
**Impact:** Five snapshots were lost on one morning, at the 6:29 and 9:00 AM closes. The 9:00 close is inside the main session.
**Root cause:** When several charts close a bar together, their webhooks arrive within seconds and compete for one script lock. Requests that could not get it in time replied `busy` and discarded the message.
**Detection:** A review of `Debug`, where every drop is recorded (the practice adopted after INC-004).
**Fix:** A busy request appends its message to an `Inbox` tab, which needs no lock, and the next request that holds the lock drains it. Queued messages arrive late, so `Latest` now refuses to replace a newer bar with an older one, and a message key stops double writes.
**Verified:** On 2026-12-17, through 2 PM CT, 61 messages were queued and none dropped.
**Lesson:** Under contention, decouple accepting a message from processing it. Then handle what a queue introduces: late and repeated messages.

### INC-009: The watchdog crashed before it could send its alert
**Impact:** The health check failed partway through, so its status block and alert e-mail were skipped. The tool meant to report failures was the one failing.
**Root cause:** The job table on the Health tab had nine rows. The first day a tenth job ran, the write size no longer matched and threw. The alert was sent after the drawing step.
**Fix:** The table is bounded to nine rows. In this repo's edition the alert is also sent *before* the tab is drawn, and a unit test forces a drawing failure to prove the alert still goes out.
**Lesson:** In a monitor, do the critical action first and the cosmetic one last. Test the monitor's own failure path.

### INC-010: A compute quota turned into missing data
**Impact:** 75 scored events from two morning sessions were permanently recorded as `NO DATA`.
**Root cause:** Two faults in a chain. Background jobs used up the daily runtime budget by mid-morning, so scoring paused as designed. When it resumed, it looked back a fixed number of rows (about 10 hours), and the morning was already outside that window.
**Fix:** Look-back now starts before the last *good* run instead of a fixed distance. Jobs were made cheaper: fewer runs, reading only the rows needed, and far fewer slow date-formatting calls. The Health tab names what is paused.
**Status:** Look-back fix in place. The runtime reduction was installed on 2026-12-17, after that day's budget was already spent, and is being measured.
**Lesson:** Graceful degradation has two halves: pausing safely and catching up completely. I had only designed the first.

### INC-011: False alarms trained the operator to ignore alerts
**Impact:** Every evening, slow charts were reported as stale for up to four hours after the market reopened, and the same e-mail was sent again and again.
**Root cause:** A 4-hour chart can't produce a new bar until four hours after the reopen, but one freshness rule applied to every chart. Separately, the alert text contained "minutes since last bar", so each message looked new to the duplicate check.
**Fix:** A `WAITING FIRST BAR` state that depends on the chart's timeframe. Alert text no longer contains changing numbers, repeats stop after three, and a recovery notice closes the loop.
**Lesson:** Alert fatigue is a reliability problem. Build the duplicate key from what is wrong, not from the message text.

### INC-012: Missing prices recorded as "no reaction"
**Impact:** Some headlines were logged as moving the market by exactly 0 points. They had been published while the price feed had a gap, so the real move was unknown.
**Root cause:** The job used the nearest available bar both before and after the headline. In a gap those are the same bar, and the difference is zero.
**Fix:** A headline is scored only if prices really cover the period. Otherwise it waits, and after an hour it is recorded as `NO DATA` with the reason. Existing false rows were repaired.
**Lesson:** Zero and unknown are different values. Storing one as the other corrupts every average built on it.
