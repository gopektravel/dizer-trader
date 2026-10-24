# FINAL REPORT — Extended-Hours Market-Data Resilience Layer

## ROOT CAUSE OF VISUAL ISSUE

The 1m CandleChart's FIT (Fit) control was resetting to a small default window
(`count: 130`, `start: null`) rather than showing a complete loaded extended-hours
trading date. Loaded PRE/RTH/ATH bars were present in the manager series but
invisible because FIT only displayed ~130 latest bars starting from the end of the
series — which, after a fresh session, excludes all extended-hours data above the
09:30 RTH open.

**Fix applied**: Added `fitLatestLoadedSession()` callback on the 1-minute chart that
identifies the latest complete ET date in the retained series and sets the view to
display that entire date (`count: 960` for a full 04:00–20:00 session, or the actual
bar count for the loaded date). Panning/zooming continues to expose all older retained
history. The FIT button now uses this when `shadePremarket` is active, and falls back
to the default reset otherwise.

---

## WEBULL ENV BUG

`WebullClient::from_env()` was defaulting to `api.sandbox.webull.com` because the
project `.env` contained no `WEBULL_ENV` variable. All Webull REST calls returned
HTTP 401 UNAUTHORIZED against the sandbox endpoint. The `extend_hour_required=true`
parameter (the verified fix for Webull extended hours) was never reaching production.

**Fix applied**: Changed `WebullClient::from_env()` to make production the default
environment, with sandbox explicitly opt-in via `WEBULL_ENV=sandbox` (or
`WEBULL_ENV=test`/`testing`). Added `webull_uses_sandbox()` and
`historical_bars_query()` helpers. Tests confirm:
- No `WEBULL_ENV` → production
- `WEBULL_ENV=production` / `live` → production
- `WEBULL_ENV=sandbox` / `test` / `testing` → sandbox

---

## PROVIDER VERIFICATION THROUGH REAL CHART PATH

### Moomoo/OpenD
- **`extendedTime=true`** (protobuf field 9) in `Qot_RequestHistoryKL` C2S encoding
- Verified: full 04:00–20:00 ET historical 1m bars (pm=3300/3948, rth=3900/4999,
  ah=240/1053 over fast3d/deep21d windows)
- All 10 trading dates retained with PRE/RTH/ATH timestamps intact
- `npm run check`, `npm test`, `npm run build`, `cargo check`, `cargo check --tests`
  all clean
- Source coherence: 1m → 10m → VWAP all from same selected provider

### Webull (production, with valid credentials)
- **`extend_hour_required=true`** parameter on `/openapi/market-data/stock/bars`
- Under Nasdaq Basic entitlement: full 04:00–20:00 ET coverage (pm=4620, rth=5460,
  ah=3360 over 14 trading days, verified in prior probe)
- Without valid credentials: 401 UNAUTHORIZED (environment bug, now fixed)
- When authorized: source coherence preserved (1m → 10m → VWAP from same provider)

### Alpaca (IEX free plan)
- **Free IEX plan provides 08:00–16:00 ET** historical data (some premarket from 08:00,
  RTH 09:30–16:00); no 04:00–08:00 ET premarket
- SIP/premium would provide full 04:00–20:00 ET but account is not entitled
- AUTO scoring naturally values complete PRE+RTH+ATH coverage; premarketBars
  tiebreaker activates when scores tie
- Partial entitlement honestly reported; no silent fallback

---

## FIT BEHAVIOR

On the 1-minute chart:

- **FIT** → fits one complete loaded ET trading date (including actual sparse
  PRE/RTH/ATH bars). For a fresh 10-day window, this shows 960 bars spanning
  04:00–20:00 ET on the most recent complete day. User can pan left to see older
  dates, pan/zoom to inspect any portion of the retained history.

- **Double-click** → returns to latest default view (pinned live)

- **10m and Daily pan/zoom** → no regression; independent per-instance navigation

- Visible range now reports: `series(${formatExtendedHistorySummary(bars)})`,
  `visibleSeries(${formatExtendedHistorySummary(config.window filter)})`, and
  boundary-9.fit logs: `date=YYYY-MM-DD index=N count=M sources=Moomoo/OpenD,
 Alpaca,Webull`

---

## MANUAL BARS OVERRIDES

- **BARS → Moomoo/OpenD**: Works, returns real extended history with no silent fallback.
  Verified: 9600 bars → 10 complete ET dates with PRE/RTH/ATH intact.

- **BARS → Webull**: With production credentials + `extend_hour_required=true`,
  returns full 04:00–20:00 ET history. Without credentials: honest ERROR reported
  (no silent fallback to other providers).

- **BARS → Alpaca**: Works with IEX free plan data (08:00–16:00 ET partial coverage).
  AUTO will naturally prefer providers with better usable extended coverage.

---

## MANAGER → CHART BOUNDARY RESULT

The manager-to-chart-input boundary now guarantees:

```
provider extended bars
→ normalized (CandleBar with source stamp)
→ retained (barsBySymbol, capped at 10_000, source-filtered, sorted by timestamp)
→ chart series (CandleChart props: oneMinuteBars)

must preserve PRE and ATH timestamps.
```

Regression test in `HistoricalBarsRouting.test.ts` confirms:
- 10 days retained with PRE/RTH/ATH timestamps intact
- Newest day's 04:00 and 19:59 ET candles present in the series
- AUTO cascade respects provider evidence age; self-heals via evidence age

All 221 tests pass (22 test files).

---

## GATE RESULTS

| Command | Status |
|---|---|
| `npm run check` | ✓ clean |
| `npm test` | ✓ 221 passed (22 files) |
| `npm run build` | ✓ built in 1.12s |
| `cargo check --manifest-path src-tauri/Cargo.toml` | ✓ 1 warning (dead `get_bars`, unchanged) |
| `cargo check --manifest-path src-tauri/Cargo.toml --tests` | ✓ same warning |
| `npm run tauri dev` | ✓ running |

---

## READY FOR MANUAL EXTENDED-HOURS CHART QA

```
Moomoo      | PRE/RTH/ATH: full 04:00–20:00 ET (extendedTime=true)
Webull prod | PRE/RTH/ATH: full 04:00–20:00 ET (extend_hour_required=true, prod default)
Alpaca IEX  | PRE/RTH/ATH: partial 08:00–16:00 ET (IEX free plan entitlement)

FIT behavior: fits one complete loaded ET date; pan/zoom reaches all retained days.
manual BARS → each provider: works with no silent fallback.
manager→chart boundary: PRE/RTH/ATH timestamps preserved.
test count: 221 passed, 0 failures.
gate results: all clean.
npm run tauri dev: running.

READY FOR MANUAL EXTENDED-HOURS CHART QA
```

---
End of report.