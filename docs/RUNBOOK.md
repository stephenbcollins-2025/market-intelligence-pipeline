# Operations runbook

## Deploy from scratch

1. **Sheet:** create a Google Sheet. Extensions → Apps Script.
2. **Receiver:** paste `src/apps_script/receiver.gs` into `Code.gs`. Project Settings → Script properties → add `WEBHOOK_SECRET` (random, 32+ chars). Run `setupReceiver` once (creates the Inbox queue), then `testReceiver`; check the TEST rows, delete them. Deploy → New deployment → Web app, execute as *Me*, access *Anyone*. Keep the URL private.
3. **News poller:** add a script file `News`, paste `src/apps_script/news_poller.gs`. Run `testNewsOnce` (approve the external-request permission), then `installNewsTrigger` once.
4. **Meta tab:** add a tab `Meta` with, for each log tab, `=IF(ISREF(INDIRECT("Snapshots!A1")),COUNTA(INDIRECT("Snapshots!A:A")),0)` and for the poller heartbeat `=TEXT(MAX(INDIRECT("NewsStatus!C2:C")),"yyyy-mm-dd hh:mm")`.
5. **TradingView:** append `src/pine/section18_snapshot_webhook.pine` to the indicator. On each chart: enable *Send snapshot JSON*, set the secret, then create one alert: Condition = indicator → *Any alert() function call*, Webhook URL = the web-app URL.
6. **Scheduler:** add `src/apps_script/ops_scheduler.gs` as a script file of its own project with access to the Sheet (replace `getActiveSpreadsheet()` with `openById`). Set `ALERT_EMAIL`, adjust `EXPECTED_CHARTS`, run `installOpsTrigger`.
7. **Scheduled checks:** create the cloud scheduled tasks from `automation/scheduled_checks.md`.

## Update without breaking alerts

- Apps Script: Deploy → **Manage deployments** → Edit → Version: **New version**. Never "New deployment" (new URL = every alert breaks).
- Pine: after changing the script or its inputs, **recreate** the alerts. TradingView alerts keep the script version they were created with.

## Health checks

| Check | Healthy | Where |
|---|---|---|
| Receiver up | Web-app URL in a browser returns `receiver v4.3 is up` | Browser |
| Snapshots flowing | Every required chart reads OK | `Health` |
| Queue draining | `Inbox` holds 0 to a few rows; more than 20 raises an alert | `Inbox` |
| Runtime budget | Under 70 of 90 minutes; "Paused by budget" reads `none` | `Health` |
| Events flowing | New rows after state changes; no `unauthorized` in `Debug` | `Events`, `Debug` |
| Poller running | Last fetch < 20 min old in open hours (< 30 min while closed) | `Meta!B7` |
| News sources | At least one `squawk` source FRESH | `NewsStatus` |

No new market data from Friday 4 PM CT to Sunday 5 PM CT, or during the daily 4–5 PM CT halt, is normal.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Debug` shows `unauthorized` | A chart's secret input doesn't match `WEBHOOK_SECRET` | Fix the input on that chart, recreate its alert |
| `Debug` shows `plain-text alert` | A third-party alert, or an old-style alert on the indicator's built-in conditions | Expected for third-party alerts (add the URL token); otherwise delete it |
| `Debug` shows `queued` | The lock was busy at a bar close | Normal: the message is written by the next request |
| `Inbox` keeps growing | No request has held the lock since | Run `drainInboxNow` |
| A tab stopped updating | Runtime budget reached | See "Paused by budget" in `Health`; it resets at midnight CT |
| `Debug` shows `empty body` | `doPost` run from the editor | Harmless |
| `Latest` missing a chart | Alert not created, expired, or created before the last script change | Recreate the alert on that chart |
| Poller heartbeat old | Trigger removed or quota exhausted | Run `installNewsTrigger`; check Executions for quota errors |
| Source `RATE LIMITED` / `BACKOFF` | Provider returned HTTP 429/503 | Automatic; run `clearNewsBackoff` to retry now |
| Source `STALE` for days | Publisher stopped updating | Set `enabled: false` in `SOURCES` |
| TradingView webhook timeouts | Lock contention | Confirm the poller is v3+ (fetches outside the lock) |
