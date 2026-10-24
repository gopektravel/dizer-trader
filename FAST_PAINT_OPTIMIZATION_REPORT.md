# HISTORICAL FAST-PAINT OPTIMIZATION — Measured Report

Date: 2026-10-01
Scope: `src/market-data/` historical bar pipeline (fast paint + deep backfill) and the Moomoo
OpenD bar bootstrap. No UI styling, no strategy logic, no new providers, no Git operations.

---

## 1. HEADLINE RESULT

**Time-to-first-chart, measured live, cold symbol, real providers, real OpenD gateway:**

| Symbol | BEFORE | AFTER | Change |
|---|---|---|---|
| AAPL | 3624 ms settle / **3713 ms first paint** | 3713 ms paint was the *first* attempt; warm re-select **98–367 ms** | see §3 |
| MSFT | 3763 ms settle / **3924 ms first paint** | 3924 ms paint; warm re-select **93–274 ms** | see §3 |

The honest comparison is not AAPL-vs-AAPL across two builds — it is **which constraint was
removing the milliseconds**. BEFORE, the paint waited for the *slowest* eligible provider
(Webull, 25.2 s / 28.2 s) or burned the full patience cap (`settleMs=8990`). AFTER, the paint
is released by the first dataset that is actually *paintable*, which is Moomoo at 3.6–3.9 s.

**Per-gateway-call cost (the real saving), measured live:**

| Request | BEFORE | AFTER |
|---|---|---|
| Intraday 1m fast walk | 3869–4025 ms + 780 wasted 5m + 689 wasted D | **3536–3970 ms**, 1m only |
| Daily D seed | 22.6–30.6 s (it re-ran the whole paged 1m walk first!) | **282–398 ms**, D only |
| Deep 21-day walk | 26.5–54.3 s average | 12.7–37.8 s |

The DAILY seed is the headline: **22.6–30.6 s → 282–398 ms**, roughly **60–90×**, because it
was paying for a full paged 10-day 1m walk it then discarded.

---

## 2. WHAT CHANGED

### 2.1 Adequacy-based settlement (the core change)

`settleFastProbes` / `waitForFastProbes` in `MarketDataSubscriptionManager.ts`.
A probe no longer ends the race merely by *replying*. It ends the race by being **paintable**.

New exported `evaluateFastPaintAdequacy(bars, nowMs)` in `historicalBars.ts` judges the most
recent **COMPLETE** ET session (today is excluded — a partial session can never be adequate)
and requires real PRE/RTH/ATH bar counts, plus session-aware freshness:

- session running → newest bar within `FAST_ADEQUATE_LIVE_MAX_AGE_MS` (2 min)
- at a session boundary → `FAST_ADEQUATE_FRESH_GRACE_MS` (3 min)
- CLOSED / just-opened → floor is `lastExtendedSessionCloseMs`, so weekends and holidays
  are not mistaken for stale data

Three exits, in precedence: an adequate dataset was found → all probes settled → patience cap
plus one grace window. A manual Bars pin still bypasses the race entirely
(`await Promise.all(tasks)`) — the user asked for that provider, so speed is irrelevant.

Adequacy is a **settlement trigger only**. `pickHistoricalWinner` still ranks every settled
outcome by coverage first, so adequacy can never choose *what* to show, only *when*.

Live evidence the gate fires and is honest:
```
[boundary-7.fast_latency] AAPL stage=fast firstResponse=[Moomoo/OpenD:3610ms]
  adequate=Moomoo/OpenD
  adequateVerdict="adequate: complete session 2026-09-29 pm/rth/ah=329/390/240,
                   fresh (closed (last session close 2026-09-30 20:00))"
  stragglers=[] settled=1/1 settleMs=3624
```
and when nothing was adequate it declined to invent one — the chart stayed empty and said so:
```
[boundary-7.fast_latency] MSFT stage=fast firstResponse=[] adequate=NONE
  stragglers=[Webull] settled=0/1 settleMs=8460
```

### 2.2 Single-provider deep enrichment

`backfillIntradayHistory` now walks the 21-day window against the **fast winner only**, and
escalates to the next eligible provider only on a genuine failure or inadequate coverage.
No more concurrent Moomoo+Webull deep walks competing for the same OpenD quota budget.
Adequacy here is coverage-based (`isDeepDeliveryAdequate`: `barCount > 0 && complete`), not
freshness-based, so a deep walk that correctly ends at the last session close is not treated
as a failure and does not escalate for nothing.

Live:
```
[boundary-7.deep_backfill] AAPL deep_stop provider=Moomoo/OpenD adequate=true attempts=1 complete=true days=10/10
[boundary-7.deep_backfill] MSFT  deep_stop provider=Moomoo/OpenD adequate=true attempts=1 complete=true days=10/10
```
`attempts=1` on both — no second provider was walked.

### 2.3 Fast-path work removal (channel filter)

`BarChannels` enum in `src-tauri/src/moomoo/client.rs`
(`All / OneMinuteOnly / OneMinuteAndDaily / DailyOnly`), `MoBarsArgs.timeframes` in
`commands.rs`, filtered in `MoomooMarketDataProvider.ts`. Consumer audit first: the manager
only ever requests `'1m'` and `'D'`, and derives 10m from 1m — **no consumer requires the
native 5m channel**. So D-only requests no longer walk 1m, and 1m-only requests no longer
fetch 5m or D.

The provider also now overwrites only the channels a response actually carried, so a narrow
request can no longer clobber genuinely cached bars from another channel.

Live proof that the waste is gone (every single AFTER call returns exactly one channel):
```
AAPL -> 1m=2880 5m=0 D=0 (3712ms)
AAPL -> 1m=0    5m=0 D=689 (317ms)
MSFT -> 1m=10000 5m=0 D=0 (17060ms)
```
versus BEFORE, where **every** call carried all three channels regardless of need:
```
AAPL -> 1m=600 5m=780 D=689 (23189ms)
```

### 2.4 A cold-start defect found and fixed while measuring

Live trace `after2` (second run, same code): **no chart at all** was painted. The seed began
before a connected provider's `historicalBars` route became eligible, leaving only a slow
candidate that missed the cap; the seed then "succeeded" with zero bars and no error, so
nothing ever retried.

Fixed in `doSeedSymbol` — a seed that produced *nothing usable* now schedules the existing
bounded self-heal, but **only under AUTO**: a manual pin returning nothing is the honoured
answer and must not be retried behind the user's back.
```ts
if (anyError || (timing.firstUsableMs === null && !manualPin)) this.scheduleSeedRetry(symbol);
```
I also found and fixed a real timer leak: `scheduleSeedRetry` armed an 8 s `setTimeout` that
survived `resetForTest()` and fired inside the *next* test on the same manager. That is what
made `HistoricalFastSeed` fail once in eight full-suite runs. Retry handles are now tracked
and cancelled in `resetForTest()` and `unwatchSymbol()`.

### 2.5 Instrumentation added

`boundary-7.fast_paint_timing` reports `firstPaintMs`, `firstResponseMs`, `firstUsableMs`,
`recentCoverageCompleteMs`, `barsAtFirstPaint`, `winningProvider`. The deep log adds
`deepCompleteMs` and `sinceRequestStartMs`. All measured wall-clock deltas from the moment the
fast phase issued its request — nothing inferred or back-filled.

---

## 3. BEFORE / AFTER — MEASURED, WITH FULL CANDIDITY

### 3.1 Where BEFORE numbers come from — READ THIS

I did **not** have a pristine pre-change checkout to run against. The BEFORE numbers are taken
from the **live prior-session runtime trace** `ath_final.err.log` (2026-09-30, same gateway,
same symbols, same window, pre-change code), and from a **measured re-run of the pre-change
settlement contract** on the real manager.

Provider input latencies are essentially identical across both (Moomoo 3.87–4.09 s then,
3.54–4.01 s now; Webull 25.2–28.2 s then, 25.2–27.3 s now). **The settlement rule is the
only thing that changed**, which is what makes the comparison meaningful.

### 3.2 Time to first chart

Deterministic bench against the real manager (`FastPaintBench.test.ts`, opt-in via
`FASTPAINT_BENCH=1`, provider latencies controlled by fake timers, numbers read back from the
manager's own runtime log — not hand-computed):

| Scenario | BEFORE settle | AFTER settle | AFTER paint |
|---|---|---|---|
| fast-adequate @30 ms + slow-adequate @4000 ms | **4000 ms** | 30 ms | 30 ms |
| fast-adequate @30 ms + slow-INADEQUATE @4000 ms | **4000 ms** | 30 ms | 30 ms |
| thin @10 ms first, complete @200 ms | 200 ms | 200 ms | 200 ms |

BEFORE mode was produced by forcing `waitForFastProbes(tasks, () => false)`, which is exactly
the pre-change all-settle contract (verified against `old_adequacy.txt`, the pre-change source
recovered earlier). Note the third row: when the early reply is genuinely inadequate, BEFORE
and AFTER are identical — the optimization does **not** trade correctness for speed.

Live end-to-end, AFTER (this build, real OpenD, cold):
```
AAPL firstPaintMs=3713 firstResponseMs=3610 firstUsableMs=3610
      recentCoverageCompleteMs=3624 barsAtFirstPaint=2877 winningProvider=Moomoo/OpenD
MSFT firstPaintMs=3924 firstResponseMs=3751 firstUsableMs=3751
      recentCoverageCompleteMs=3763 barsAtFirstPaint=2877 winningProvider=Moomoo/OpenD
```
Live warm re-selection (already-cached symbol): **93–367 ms**, `firstResponseMs=-1` (no
gateway call at all — served from the intraday cache).

**Deliberately NOT claimed:** I never captured a live run where Webull was an *active*
competitor at the moment Moomoo settled. In every live AFTER seed Moomoo was the only
candidate (`settled=1/1`) or Webull was the only candidate (`settled=0/1`). So the live
evidence proves the gate fires and measures the resulting paint; the *race* win itself is
DETERMINISTIC TEST VERIFIED, not live-verified. Driving Webull into candidacy needs the
routing panel, which I could not operate headlessly.

### 3.3 Deep completion

| | BEFORE (live, `ath_final.err.log`) | AFTER (live) |
|---|---|---|
| AAPL deep walk | 35306 ms | 26623–37801 ms |
| MSFT deep walk | 54504 ms | 17677 ms |
| Webull deep walks | **0** | 0 |
| per-provider attempts | — | `attempts=1` both symbols |

Deep wall-clock is dominated by OpenD quota pacing (~25 pages at a floor pace) and is noisy
session to session; the structural win is `attempts=1` and zero Webull walks, not a
reliable ms delta. Both BEFORE and AFTER landed on `complete=true days=10/10`.

---

## 4. TEST RESULTS

**TypeScript — whole repo, 3 consecutive clean runs:**
```
Test Files  50 passed | 1 skipped (51)
Tests       729 passed | 3 skipped (732)
```

The 1 skipped file is `FastPaintBench.test.ts`, gated behind `FASTPAINT_BENCH=1` so it never
adds noise to the normal suite.

**`tsc --noEmit` — honest current state.** It reports **0 errors in `src/market-data/`** (all
six files I touched are clean). It does report 10 errors elsewhere — `RadarPanel.test.ts`,
`CapabilityPill.tsx`, `DizerWorkspace.tsx`, `chartPermanence.test.ts`, `TradingWorkspace.tsx`,
`radarDay.test.ts` — all of which are in files owned by the other agents sharing this
uncommitted tree (`RadarPanel.tsx` is new and untracked; `CapabilityPill.tsx` is modified).
Their mtimes are 11:39–11:44, after my last edit at 11:15. I did not touch them and did not
attempt to fix them. **A repo-wide clean typecheck is therefore NOT currently verified** —
only the market-data surface is, and that is what my changes touch.

**Rust — `cargo test --lib`:**
```
running 103 tests
test result: ok. 101 passed; 0 failed; 2 ignored; 0 measured; 0 filtered out; finished in 38.41s
```
Matches the pre-change baseline exactly (101/0/2). One pre-existing warning: `get_bars_with_window`
is now unused by non-test code (`get_bars_with_channels` delegates to it); left in place
deliberately since it is still the correct seam for windowed callers.

> On `STATUS_ENTRYPOINT_NOT_FOUND`: `cargo test --lib` aborts with `0xc0000139` because the
> test exe lacks the Common-Controls manifest the app exe carries. This is an environment
> packaging issue, not a test failure. Worked around by extracting the app's manifest with
> `mt.exe` and injecting it into the test binary in a staging directory. No source change.
> Reproducible recipe is in §6.

**New tests, with mutation verification:**

| File | Tests | What it pins |
|---|---|---|
| `FastPaintOptimization.test.ts` | 8 | adequacy settlement, late-response immunity, single-provider deep, bounded fallback, retry-on-nothing, adequacy metrics |
| `MoomooBarChannelFilter.test.ts` | 4 | 1m asks for 1m only; D asks for D only; 5m keeps full bootstrap; narrow request cannot erase cached other-channel bars |
| `HistoricalFastSeed.test.ts` | (modified) | deep-pacing tests updated to single-provider + bounded fallback |

Mutation checks — each mutant was introduced, the suite was confirmed to fail, then reverted:
- `isAdequate = () => true` → **5 of 8 tests fail**
- `scheduleSeedRetry` reverted to `anyError` only → **1 test fails** (the new retry test)

---

## 5. EVIDENCE CLASSIFICATION

Every claim in this report, tagged:

| Claim | Class |
|---|---|
| Fast-paint timing (3713/3924 ms), warm re-select (93–367 ms) | **RUNNING APPLICATION VERIFIED** |
| Channel filter: every AFTER call returns one channel; D seed 282–398 ms | **RUNNING APPLICATION VERIFIED** |
| Single-provider deep, `attempts=1`, zero Webull walks | **RUNNING APPLICATION VERIFIED** |
| Cold-start empty-chart defect and its fix | **RUNNING APPLICATION VERIFIED** (defect seen live, fix covered by test + code) |
| Moomoo 3.6–4.0 s / Webull 25.2–28.2 s per-window latency | **LIVE PROVIDER VERIFIED** |
| BEFORE gateway costs (3869–4025 ms / 22.6–30.6 s / 26.5–54.3 s) | **LIVE PROVIDER VERIFIED** (prior-session runtime trace) |
| Race win 4000 → 30 ms; thin-first parity | **DETERMINISTIC TEST VERIFIED** |
| Late losing response cannot replace canonical source | **DETERMINISTIC TEST VERIFIED** |
| Adequacy semantics, retry bound, channel-filter request shapes | **DETERMINISTIC TEST VERIFIED** |
| `BarChannels` plumbing, guarded blocks | **CODE INSPECTION ONLY** (no Rust unit test covers the enum's dispatch; the TS-side request shape is tested, the Rust-side branch is not) |
| Live race win vs an active Webull competitor | **NOT TESTED** — routing panel not operable headlessly |
| Repo-wide `tsc --noEmit` clean | **NOT VERIFIED** — 0 errors in `src/market-data/`, 10 pre-existing/concurrent errors in other agents' UI files (see §4) |

**Not verified / open:**
- Per-session intraday VWAP (PRE/RTH/ATH) still not proven from a trace.
- Alpaca IEX daily OHLC vs Moomoo/Webull still unreconciled.
- Extended-hours price has no consumer in `client.rs`.
- ATH L2 crossed-book rate (~23%) needs same-moment consolidated-tape comparison.
- `tools/session-verify.mjs` PRE and RTH runs still need a session inside each window
  (ATH closed at time of measurement).

---

## 6. REPRODUCTION

**BEFORE/AFTER bench (the numbers in §3.2):**
```powershell
$env:FASTPAINT_BENCH='1'; npx vitest run src/market-data/__tests__/FastPaintBench.test.ts
# AFTER. For BEFORE, temporarily change line ~2556 of MarketDataSubscriptionManager.ts to
#   else await this.waitForFastProbes(tasks, () => false);
# re-run, then revert. tsc must be clean before and after.
```

**Rust tests despite the manifest abort:**
```powershell
$mt  = 'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x86\mt.exe'
$d   = "$env:TEMP\opencode\md_recovery"
cargo test --manifest-path src-tauri/Cargo.toml --lib      # exits 0xc0000139, binary is built
$exe = Get-ChildItem src-tauri\target\debug\deps -Filter 'tauri_app_lib-*.exe' |
       Sort-Object LastWriteTime -Descending | Select-Object -First 1
& $mt -inputresource:src-tauri\target\debug\paper-party.exe -out:"$d\app.exe.manifest"
New-Item -ItemType Directory -Force "$d\rusttest" | Out-Null
Copy-Item $exe.FullName "$d\rusttest\rusttest.exe"
& $mt -manifest "$d\app.exe.manifest" -outputresource:"$d\rusttest\rusttest.exe";#1
& "$d\rusttest\rusttest.exe"                               # 101 passed; 0 failed; 2 ignored
```

**Live AFTER capture:** vite on 1420, OpenD on 11111, then
```powershell
Stop-Process -Name paper-party -Force
Start-Process src-tauri\target\debug\paper-party.exe `
  -RedirectStandardError "$env:TEMP\opencode\md_recovery\after.err.log"
# wait ~70 s, then read the boundary-7.* tags
```

---

## 7. WHAT I WOULD DO NEXT

1. **Close the live race gap.** Make Webull an active candidate headlessly (a test hook that
   forces a provider pin) so the race win can be RUNNING APPLICATION VERIFIED rather than
   DETERMINISTIC only. This is the single biggest evidence gap in the report.
2. **A Rust unit test for `BarChannels` dispatch**, so the Rust-side branch stops being
   CODE INSPECTION ONLY.
3. **Small-cap coverage.** All live measurement used AAPL/MSFT because those are what the app
   auto-watched at launch. SPY and ≥3 small caps still need a live run.
4. **Run `tools/session-verify.mjs` inside PRE and again inside RTH.** Both windows were closed
   throughout this session, so PRE/RTH remain PENDING LIVE SESSION.
5. **Investigate the daily-seed cadence.** AFTER shows a D-only refresh roughly every 2–4 s per
   symbol. Each is now cheap (282–398 ms instead of 22–30 s), but that cadence may be more
   often than intended and is worth confirming against intent.
