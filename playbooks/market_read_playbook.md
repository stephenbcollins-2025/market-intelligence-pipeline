# Playbook: pre-session market read

An analysis runbook that an AI agent (or a person) follows to turn the pipeline's data into a session plan for Micro Nasdaq futures (MNQ). The scheduled checks run it in short form; the full version runs on demand.

**Configuration used in examples:** max risk $500 per account per trade, N funded accounts that may be copy-traded. Adjust to your own risk rules.
**Delta mode:** on a repeat run, report only what changed since the last read.

---

## Step 1: Pull the data

All logs append, newest rows at the bottom. Sheet ID: `<SHEET_ID>`.

1. **`Meta!A1:B7` first.** B2 = Snapshots last row, B3 = newest bar (CT), B4 = Events last row, B5 = News last row, B6 = NewsStatus last row, B7 = poller heartbeat. 0 = tab missing. Never use the grid row count.
2. **`Latest`**: one row per symbol + timeframe. Expected MNQ1! and MES1! on 5 / 30 / 60 / 240, plus MNQ1! 40R (40-tick range chart mirroring the execution chart). Name any missing row.
3. **`Snapshots` tail** (N = Meta!B2): full read `A{N-450}:BD{N}` (~14 h); delta read `A{N-60}:BD{N}`. Sort by `bar_close_ms` (not the text time), drop duplicates on sym + tf + bar_close_ct, ignore `sym = TEST`.
4. **`Events`** `A1:O{Meta!B4}`. If only a header exists, report "Events feed: no rows received", never "no signals". Mention `Debug` only if it shows `wrong secret` or unexpected traffic.
5. **Freshness:** 5m rows older than ~35 min during market hours = stale. No data Fri 4 PM → Sun 5 PM CT and during the 4–5 PM CT halt is normal.

**News**

6. **`NewsStatus` then the bottom ~100 rows of `News`.** If the heartbeat (Meta!B7) is older than ~20 min in open hours, say the poller is down and use the fallbacks.
   - **Squawk group** (`category = squawk`), read as one stream: FinancialJuice (fastest, often rate-limited), investingLive (macro, rates, central banks, data prints, 24/7), Seeking Alpha Breaking (US equities, tech, earnings). Healthy if **any** is FRESH; report a story once, naming the earliest source.
   - Others: CNBC, Google News market-movers search, Federal Reserve press releases (shows QUIET), BBC World.
7. **Fallbacks:** fetch the investingLive or FinancialJuice RSS directly; then web search. Say which items came from search.
8. **Economic calendar:** confirm today's release times and forecasts by search; convert to CT; check actuals for anything already out.

### Field meanings (Central time)
- `state` = dominant side + state + grade. Scores are confluence points, not win probabilities.
- `htf` = EMA21 votes on 10m/30m/90m/4H; `guard` = OPEN / LONGS OFF / SHORTS OFF from the 1H + 12H trend guard.
- `liquidity` / `structure` / `displacement` = short-lookback sweep / CHOCH / displacement flags.
- `model_*` = the indicator's virtual model, not broker data.
- Levels: `pdh/pdl/pdc` prior session · `pwh/pwl` prior week · `asia_h/l` 7–11 PM CT · `london_h/l` 1–4 AM CT · `ny_mid_open` 11 PM CT · `day_h/l` since 5 PM CT · `orb_h/l` 8:30–8:45 CT · `vwap` from 5 PM CT.
- Before 1 AM CT London fields are yesterday's; before 8:45 AM CT ORB fields are yesterday's.

## Step 2: Analyze (in order)

1. What changed since the last read
2. Top-down 4H → 1H → 30m → 5m: regime, HTF alignment, ADX / DI, RSI, ATR ratio
3. Dealing range and premium / discount
4. Liquidity map: which levels are taken vs resting
5. Swings, CHOCH, market-structure shifts (including Events)
6. SMT divergence: MNQ vs MES at the same extremes
7. Confluence scorecard, long vs short
8. Market-maker read: inducement, resting stops, next draw on liquidity
9. Plan A / Plan B: zone, trigger, invalidation, T1 / T2, no-trade conditions
10. **Sizing:** MNQ = $2 per point per contract. `contracts = floor(500 / (stop_pts × 2 + 2))` (≈$2 round-turn costs). C grade = reduced size; copy across all accounts only on A/A+ with SMT.

## Step 3: News
High-impact releases (CT, forecast, prior, actual), what a hot vs soft print does to NQ, market-moving headlines with sources, source-health line, no-trade windows.

## Output
1 Bottom line · 2 Data time and feed health · 3 Top-down · 4 Liquidity map · 5 Structure · 6 SMT · 7 Scorecard · 8 Market-maker read · 9 Plan A / B / no-trade · 10 Sizing · 11 News · 12 Rules for today

*Decision support, not financial advice. A human makes every entry and stop decision.*
