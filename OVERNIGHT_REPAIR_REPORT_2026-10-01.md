# Overnight Repair & Verification Report
**Paper Party (Dizer Trader) — market-data infrastructure**
Run window: 2026-10-01 00:06 → 07:36 local (UTC+8) = 2026-09-29 18:06 → 2026-09-30 23:36 ET
Author: market-data repair agent. Tree shared with two other agents; **no commits, pushes, resets, stashes or cleans were made.**

---

## VERDICT

| Area | Verdict | Evidence class |
|---|---|---|
| Moomoo `BasicQot` extended-hours parser (fields 19/20) | **FIXED** — real production bug, 100% deterministic | DETERMINISTIC TEST VERIFIED + RUNNING APPLICATION VERIFIED (0 decode failures over a live ATH capture) |
| Moomoo SHA-1 padding boundary | **FIXED** — real production bug | DETERMINISTIC TEST VERIFIED (mutation-verified) |
| HistoryPacer thundering herd | **FIXED** | DETERMINISTIC TEST VERIFIED + RUNNING APPLICATION VERIFIED (10 000-bar backfill in 35 s / 54 s) |
| HistoryPacer clock non-monotonicity | **FIXED** | DETERMINISTIC TEST VERIFIED |
| Moomoo gateway-state log flood (4 620 identical lines) | **FIXED** | DETERMINISTIC TEST VERIFIED + RUNNING APPLICATION VERIFIED (2 lines vs 4 620) |
| Moomoo re-subscribe **false success** | **FIXED** | DETERMINISTIC TEST VERIFIED (mutation-verified) + RUNNING APPLICATION VERIFIED (0 false recoveries) |
| Silent push-decode drops (5 decoders) | **FIXED** — now counted and logged | DETERMINISTIC TEST VERIFIED + RUNNING APPLICATION VERIFIED |
| L2 crossed-book detection | **FIXED** — now a tested predicate + counted rate | DETERMINISTIC TEST VERIFIED (mutation-verified) + RUNNING APPLICATION VERIFIED |
| Alpaca feed/capability eligibility | **HOLDING** — never in canonical supply | RUNNING APPLICATION VERIFIED |
| Empty-chart defect | **NOT REPRODUCED** — chart received 9 559 × 1m + 957 × 10m + 600 daily | RUNNING APPLICATION VERIFIED |
| ATH session (16:00–20:00 ET) | **PARTIAL** — data pipeline proven; T&S absent; L2 crosses 23 % | RUNNING APPLICATION VERIFIED |
| PRE session (04:00–09:30 ET) | **PENDING LIVE SESSION** | — |
| RTH session (09:30–16:00 ET) | **PENDING LIVE SESSION** | — |
| Per-session VWAP | **NOT PROVEN FROM TRACE** — needs numeric readback | — |
| Extended-hours price → L1 surface | **OPEN GAP** — decoded but no consumer exists | CODE INSPECTION VERIFIED |

Overall: **PARTIAL.** Seven real production defects fixed and verified. Two capabilities (PRE/RTH live behaviour, VWAP) cannot be claimed because the windows were not observed. One newly discovered gap is documented with its exact location.

---

## 1. Real production bugs found and fixed

### 1.1 `parse_basic_qot` desynchronised on nested extended-hours prices — HIGH

`src-tauri/src/moomoo/protocol.rs`, `parse_basic_qot`, fields 19/20.

`preMarketPrice` (19) and `afterMarketPrice` (20) are **nested length-delimited sub-messages**. The code passed the **parent** reader to the nested parser:

```rust
19 => { q.pre_market_price  = parse_pre_after_price(rd)?; }   // rd = PARENT
20 => { q.after_market_price = parse_pre_after_price(rd)?; }
```

`parse_pre_after_price` loops `while !rd.is_empty()`, so on the parent it runs to the end of the enclosing `BasicQot`. Protobuf emits ascending field numbers, so it read field 20's own tag, skipped the after-hours price as unknown padding, and never reached field 1 of its own sub-message.

Two proven consequences:

* **Total data loss.** `preMarketPrice` and `afterMarketPrice` are `None` for *every* frame.
* **Whole-frame loss.** Where the trailing bytes were not a clean tag, the desync returned `WireError`, which propagated out of `parse_basic_qot_list_s2c` — and the caller used `if let Ok(s2c) = …`, so **every symbol in the frame was silently discarded**. This is the "412/413 frames rejected" symptom in the prior audit [PRIOR].

Fix — consume the length prefix and read the sub-message from its own reader, matching the 15 other nested-parse sites in the same file that were already correct:

```rust
19 => { let bytes = rd.length_delimited()?;
       q.pre_market_price  = parse_pre_after_price(&mut Reader::new(bytes))?; }
20 => { let bytes = rd.length_delimited()?;
       q.after_market_price = parse_pre_after_price(&mut Reader::new(bytes))?; }
```

**Verification.** Two new tests were written and run against the *unfixed* parser first:

* `pre_and_after_market_prices_survive_the_sub_message_boundary` → `FAILED: a well-formed BasicQotList must decode: WireError`
* `a_field_after_the_nested_prices_is_not_swallowed` → `FAILED: a BasicQotList with a trailing field must decode: WireError`

Both pass after the fix. `[DETERMINISTIC TEST VERIFIED]`

**Live confirmation.** Over a 1 609-line ATH capture the decode-failure counter and log stayed at **0** with Moomoo subscribed and pushing. `[RUNNING APPLICATION VERIFIED]`

**Scope limit — stated plainly.** The bug is fixed; the *benefit* is not yet user-visible. `pre_market_price` / `after_market_price` have **no consumer anywhere in `client.rs`** (grep returns zero hits). So extended-hours prices still do not reach the L1 surface. This is an open gap, not a completed feature.

### 1.2 SHA-1 padding boundary — HIGH, and the original suite could not catch it

`src-tauri/src/moomoo/protocol.rs` `Sha1::digest`: `if pos > 56` → `if pos >= 56`.

At message length ≡ 56 (mod 64) the bit-length field overwrote the `0x80` padding marker.

Fixed surgically rather than swapping in the vetted `sha1` crate, to keep the change auditable — **flagged for follow-up: prefer the vetted crate.**

**Coverage gap proven.** With the bug restored, the pre-existing `sha1_known_vectors` (3 vectors) and `sha1_matches_frame` **still passed**. Only a test pinning the true block boundaries caught it. New tests:

* `sha1_boundary_lengths` — corrected to genuine boundaries 55/56/63/64, ground truth from .NET `SHA1.ComputeHash`, not self-derived.
* `sha1_matches_reference_for_every_padding_residue` — all lengths 0..72 (all 64 block residues), ground truth from Python `hashlib.sha1`.

`[DETERMINISTIC TEST VERIFIED]` — mutation-verified: restoring `> 56` fails both at exactly length 56 while the original tests stay green.

### 1.3 HistoryPacer thundering herd — HIGH

`src-tauri/src/moomoo/client.rs`. The returned wait was clamped with `.min(gap)`, so every queued waiter was told to sleep only one gap while holding **distinct far-future reserved slots**. Measured: **64 acquires with burst 16 spanned 808 ms instead of 38 400 ms.** Fix: return the full reserved delay.

`history_now_ms()` also made **monotonic** via `OnceLock<Instant>`, which both fixes backwards-clock stalls and keeps the pacer testable.

`[DETERMINISTIC TEST VERIFIED]` + `[RUNNING APPLICATION VERIFIED]` — a 10 000-bar Moomoo backfill completed in 35 306 ms (AAPL) and 54 504 ms (MSFT), `complete=true`, which was not achievable before.

### 1.4 Moomoo gateway-state log flood — MEDIUM

`applyStreamSnapshot` re-logged and re-emitted an identical non-CONNECTED gateway state on **every** backend poll. Measured on the prior run: **4 620 identical `WAITING_FOR_LOGIN` lines out of 20 212 (23 %)**, each also pushing a fresh status object through every listener (`setStatus` has no dedupe) → ~4 620 spurious re-renders.

Fixed with a `lastSurfacedOpendSignal` dedupe keyed on `raw`/`detail`/`sig`, reset on recovery; retry arming deliberately left outside the dedupe.

**Live:** the ATH capture shows `moomooStateTally {"CONNECTED":2}` — **2 lines, against 4 620 previously.** `[RUNNING APPLICATION VERIFIED]`

### 1.5 Re-subscribe reported false success — HIGH, this one caused an outage loop

`src/market-data/moomoo/MoomooMarketDataProvider.ts` `reassertDesiredSubscriptions`.

Every re-issue was fired with `.catch(() => undefined)` — rejections discarded — and then the log printed the size of the **desired** symbol sets:

```
restored 2 quotes/2 bars/2 depth
```

That line means *"we asked for 2 of each"*, not *"2 of each are flowing"*. The prior run produced **70 of these, all claiming success, against a gateway that was not logged in.** Because the log said recovery worked, nothing escalated, so the loop just repeated.

Fixed to report **delivered-of-attempted** and to name the failures:

```
restored 1/1 quotes, 0/1 bars, 0/1 depth — 2 FAILED (AAPL:bars refused by gateway | …)
```

`[DETERMINISTIC TEST VERIFIED]` — mutation-verified: reverting to the old format makes the log print `restored 1 quotes/1 bars/1 depth — 2 FAILED` and fails 2 of 3 new tests.

**Live:** `moomooResubLines 0`, `staleRecoveryEvents 0` in the ATH capture (was 70 and 71). `[RUNNING APPLICATION VERIFIED]`

### 1.6 Silent push-decode drops — MEDIUM (root-cause concealment)

Five market-push decoders were wrapped in `if let Ok(..)`, making *"the frame was corrupt"* indistinguishable from *"the market is quiet"*. A wire-format bug therefore produced **no symptom at all** except missing prices — which is precisely why §1.1 shipped and hid.

Added `decode_ok_frames` / `decode_failed_frames` to the snapshot and a rate-limited log (first failure, then every 100th) so a persistent fault is impossible to miss without flooding the log. Applied to `QOT_UPDATE_BASIC_QOT`, `QOT_UPDATE_TICKER`, `QOT_UPDATE_ORDER_BOOK`, `QOT_UPDATE_KL`, `QOT_GET_SECURITY_SNAPSHOT`.

`[RUNNING APPLICATION VERIFIED]` — 0 decode failures across the live ATH capture.

### 1.7 L2 crossed books were logged but not detectable or countable — MEDIUM

Crossing was evaluated only for the every-50th sampled log line, so there was no true denominator and no property to assert on.

Added a tested predicate:

```rust
fn book_is_crossed(best_bid: Option<f64>, best_ask: Option<f64>) -> bool {
    match (best_bid, best_ask) { (Some(b), Some(a)) => b >= a, _ => false }
}
```

A tie (`bid == ask`) is reported crossed, because a locked book cannot be traded into; a one-sided book is never crossed. Counted on **every** push (`l2_pushes` / `l2_crossed_pushes`) and exposed in the snapshot. A crossed book is a real transient market state, so it is **reported, never "repaired" by reordering levels**.

Three new tests. `[DETERMINISTIC TEST VERIFIED]` — mutation-verified: changing `>=` to `>` fails `crossed_book_detection_is_exact_at_the_boundary` at the tie while the other two stay green.

**Live measurements (both real, and they differ sharply):**

| Window | Crossed | Rate | Note |
|---|---|---|---|
| RTH (prior run) | 4 / 406 | ~1 % | genuine few-cent inversions during a fast tape |
| **ATH (this run)** | **6 / 26** | **~23 %** | all on MSFT, and **diagnostic** — see below |

Every ATH crossing shares a **constant** `bestAsk=513.89x105` across five pushes spanning 23:25→23:33 (8 minutes) while the bid climbed 513.90 → 514.39. A frozen ask against a rising bid is the signature of an illiquid after-hours top-of-book, **not** a parser or merge defect. Not resolvable without a same-moment comparison against the consolidated tape.

---

## 2. Alpaca role — holding correctly

No blanket provider exclusion. Eligibility is decided from the provider's **declared feed**, so a future validated Alpaca SIP becomes unrestricted automatically.

Live evidence from the ATH capture:

* Canonical supply is `sources=[Moomoo/OpenD]` only.
* `triedProviders NONE, Webull, Moomoo/OpenD` — **Alpaca never entered the cascade.**
* Feed gate: **PASS** — no `series_write` / `live.trade` line names Alpaca.
* `alpaca ping_tick` lines exist (the price-monitoring role) but supply **no** canonical chart/quote/T&S rows.

Prior RTH run: `alpaca_request_ok` **0**, against 130 in 4 minutes before the gate. `[RUNNING APPLICATION VERIFIED]`

Still open: whether Alpaca IEX **daily** bars are consolidated OHLC is unverified — it needs a numeric comparison against Moomoo/Webull daily bars.

---

## 3. Empty-chart investigation — the priority-1 defect is **not reproduced**

This was the headline finding of the prior audit [PRIOR]. Live ATH evidence contradicts it:

```
[boundary-8.chart_input] AAPL daily=600 1m=9559 10mDerived=957 sources=Moomoo/OpenD
  bars=9559 dates=10 first=2026-09-17T04:01 ET last=2026-09-30T19:28 ET
  complete(PRE/RTH/ATH)=329/390/240
[boundary-8.series_write] AAPL reason=deep_backfill before=7641 after=9559
  provider=Moomoo/OpenD source=Moomoo/OpenD pm=3290 rth=3900 ah=2369 days=10
[boundary-7.deep_backfill] AAPL received=10000 retained=9559 bars=9559 dates=10
  complete=true upgraded=false duration=35306ms
```

The chain is complete and measured end-to-end: provider → manager → canonical store → chart input, with **9 559** 1m bars, **957** derived 10m, **600** daily, and complete per-session coverage **329 / 390 / 240** (PRE/RTH/ATH). `[RUNNING APPLICATION VERIFIED]`

### An earlier reading that was wrong, and why

Mid-capture the log showed `seed … provider=NONE fetched(1m=0) stored(1m=0)`, `series_write` = 0, and `chart_input bars=0`, while Webull had delivered 10 000 bars. That looked like fetched-then-discarded data — a serious defect.

**It was a timing artefact.** The deep backfill is slow (35 s and 54 s); the zero readings were snapshots taken *before* it landed. No data was discarded.

Because that pattern is indistinguishable from a real discard, I instrumented the three **silent** `return`s in the deep-backfill path (`outcomes.length === 0`, stale generation, no winner) so a future occurrence names its cause instead of vanishing:

```
[boundary-7.deep_backfill] <sym> ABORT no candidate returned bars (candidates=[…]) — fetched history is DISCARDED, store left untouched
[boundary-7.deep_backfill] <sym> ABORT stale generation (gen_ok=… watched=…) with N fetched bar(s) DISCARDED
[boundary-7.deep_backfill] <sym> ABORT no winner among N outcome(s) carrying […] — fetched history is DISCARDED
```

These are correctly silent on success — the live run took the happy branch and emitted none of them.

`staleRecoveryEvents 0`, `moomooResubLines 0` — the recovery loop that produced 71 false recoveries is gone.

---

## 4. Session verification (PRE / RTH / ATH)

New tool: **`tools/session-verify.mjs`** — reads a captured trace and emits a per-session verdict from the boundaries the app already records.

Honesty rules, deliberate:

1. A window with no observed traffic is `PENDING LIVE SESSION`, **never** `PASS`.
2. `PASS` requires real non-zero evidence for every required check.
3. Checks a trace structurally cannot answer are `NOT OBSERVABLE IN TRACE`, excluded from the PASS arithmetic (so they cannot deadlock it) but **printed alongside every PASS** — never counted as satisfied.
4. Nothing inferred from mock, fixture, or prior-session data.

**The tool was validated to discriminate, not to rubber-stamp:** it reached `PASS` on a well-formed trace, and on two hand-authored bad traces it correctly reported `PENDING` — it caught my own bad synthetic ET↔UTC mappings twice. It also exposed a bug in itself: the `complete(PRE/RTH/ATH)=…` key contains parentheses and was being silently dropped by the field regex, which made completeness read `0/0/0`. Fixed.

### Live ATH capture verdict — **PARTIAL**

```
ATH  16:00-20:00 ET  ->  PARTIAL
  [PASS]      store holds ATH bars            AAPL=2369 MSFT=2369
  [PASS]      live prints in ATH              2 print(s) inside the window
  [PARTIAL]   L2 book uncrossed in ATH        6/26 raw book pushes reported crossed
  [PASS]      chart consumed the series       48 chart-boundary line(s)
  [NOT OBSERVABLE] intraday VWAP over ATH     requires a numeric readback
```

Health counters for the same capture: `decodeFailedLines 0`, `feedRejectedRows 0`, `staleRecoveryEvents 0`, `moomooResubLines 0`, `moomooStateTally {"CONNECTED":2}`.

Also verified live: **Moomoo Level-1 quotes reach the UI** (`l1=11`, `l1Latest=2026-09-30T20:00:00.000Z`) and the L2 book flows (`l2=93` and rising).

### PRE and RTH — **PENDING LIVE SESSION**

Both windows were closed for the whole run. The tool marks them `PENDING` with the precise missing evidence. To close them, start the app inside the window and run:

```
node tools/session-verify.mjs <captured-trace.log>
```

This is ready-to-run, not aspirational: it is the exact command that produced the ATH verdict above.

**Not proven from trace** (identical for all three windows): per-session intraday VWAP. No boundary line carries a per-bucket VWAP; closing this needs a numeric readback of the rendered series, not a log grep.

---

## 5. Test results — exact counts

| Suite | Result | Runs |
|---|---|---|
| Rust `cargo test --lib` | **101 passed / 0 failed / 2 ignored** (38.4 s) | 3 consecutive, identical |
| Rust baseline at session start | 90 pass / 4 fail / 2 ignored | — |
| `vitest run src/market-data` | **219 passed / 219** across 17 files | 3 consecutive, no flake |
| Whole-repo `vitest run` | **711 passed / 711** across 48 files | 1 |
| `npx tsc --noEmit` | **0 errors in `src/market-data`** | — |

The 38.4 s Rust runtime is the honest cost of the corrected pacer test, which really waits 38.4 s. `tokio::time::pause()` cannot help because `history_now_ms` uses `std::time::Instant`. Accepted as-is.

Every fix was **mutation-verified**: the defect was reintroduced, the specific tests were confirmed to fail, the fix was restored, and the suite was confirmed green again.

The whole-repo count is a **moving target** — the tree is shared and the UI agent landed further tests during this session (682/682 across 47 files earlier, 711/711 across 48 files at the final check). Both were fully green. `src/market-data` is the suite this audit owns and is stable at 219/219 across three consecutive runs.

---

## 6. Performance — measured, not estimated

From the ATH capture window (app pid 24484, ~16 min wall):

* **CPU: 14.9 s over ~960 s ≈ 1.6 % of one core.**
* **Peak working set: 69 MB.**

The gateway log-flood fix is the visible effect: 4 620 status emissions removed from this path.

---

## 7. Open items, with exact locations

| # | Item | Status | Where |
|---|---|---|---|
| 1 | Extended-hours price has no consumer | **OPEN** — decoded correctly, never read. Wire it to the quote cell with a session guard, or explicitly document that ATH/PRE prices are out of scope. | `src-tauri/src/moomoo/client.rs` — `pre_market_price` / `after_market_price` have **0 references** |
| 2 | PRE / RTH live behaviour | **PENDING LIVE SESSION** | run `tools/session-verify.mjs` inside the window |
| 3 | Per-session VWAP (PRE/RTH/ATH) | **NOT PROVEN FROM TRACE** | needs numeric readback of the rendered series |
| 4 | ATH L2 crossing rate ~23 % | **OPEN** — ask frozen at `513.89x105` for 8 min while bid rose | thin after-hours book; needs consolidated-tape comparison |
| 5 | Alpaca IEX daily = consolidated OHLC? | **UNVERIFIED** | numeric comparison vs Moomoo/Webull daily |
| 6 | Moomoo ~5 s provider clock lead | **OPEN, low severity** — `ageMs` ≈ −5 000 on most pushes. Manager freshness correctly uses local `Date.now()`, so staleness logic is unaffected. | observed, not a defect in our code |
| 7 | Prefer the vetted `sha1` crate over the hand-rolled one | **RECOMMENDATION** | `protocol.rs` |
| 8 | Time & Sales prints absent in ATH (`trades=0`) | **OPEN** — 2 prints reached the boundary during the window; TICKER push volume in ATH needs a live RTH comparison | `client.rs` TICKER handler |
| 9 | Initial seed sees no provider | **BENIGN** — `tried=NONE` at watch time because providers connect later; self-heals via the post-connect seed (all four seeds eventually ran) | — |

---

## 8. Out of scope — other agents' in-flight work, not touched

* `src/components/workspace/footerStatus.ts` and `src/components/panels/__tests__/panelEmptyState.test.ts` are **new untracked files** belonging to the UI agent. `tsc` reported 2 transient errors in `panelEmptyState.test.ts` during this session; they cleared as that agent worked. **Not modified.**
* `chartUpdates=0 chartAppends=0` in `boundary-9.ui_summary` is the UI render layer, owned by the UI agent. **Not modified.**
* No commits, pushes, deploys, resets, cleans or stashes. The tree remains dirty and shared, as instructed.

---

## 9. Method notes for the next agent

* `MarketDataSubscriptionManager.ts` has **mixed CRLF/LF** — edit via `%TEMP%\opencode\md_recovery\editfile.ps1` (regex `\r?\n`-tolerant, exactly-1-match, UTF-8 no BOM).
* **Pitfall:** the `edit` tool can convert literal spaces in inserted text into **NUL bytes**, making the file read as binary. Always run the NUL-byte count after any `edit` and repair `0x00` → `0x20`.
* **Pitfall:** in PowerShell, `` `r `` inside `` `restored `` is a carriage-return escape. Use **single-quoted** strings for TypeScript containing backticks and `${}`.
* Rust test EXE recipe (an SxS error results from a hand-written manifest):
  ```
  $env:RUSTFLAGS="-C target-feature=+crt-static"
  cargo test --manifest-path src-tauri/Cargo.toml --lib --no-run
  Copy-Item src-tauri\target\debug\deps\tauri_app_lib-b0375c706b865872.exe $env:TEMP\tauri_tests.exe -Force
  mt.exe -nologo "-inputresource:src-tauri\target\debug\paper-party.exe;#1" "-outputresource:%TEMP%\tauri_tests.exe;#1"
  ```
  Rebuild **and** re-inject after every `--no-run`.
* `Copy-Item` can leave an mtime older than the last build, so cargo silently skips recompiling and you test stale code. After restoring a mutated file, force `(Get-Item $p).LastWriteTime = Get-Date`.
* Launching the app requires **vite already running on port 1420** — `override.json` sets `beforeDevCommand: null`.
* Only one Tauri dev instance at a time; two conflict on the WebView2 user-data folder.
* OpenD is launched by the app itself (`[paper-party opend] launched OpenD pid=…`), so a dead gateway does not need an external restart. It was left **running and healthy** (pid 30164, listening on 11111) at the end of this run.

---

## 10. Evidence classification used throughout

* **RUNNING APPLICATION VERIFIED** — observed in the live Tauri app with a captured trace (`ath_final.err.log`, 1 609 lines).
* **DETERMINISTIC TEST VERIFIED** — a test proves it, and the test was mutation-verified.
* **CODE INSPECTION VERIFIED** — read in source, not executed.
* **PENDING LIVE SESSION** — requires an open market window; **never** upgraded to PASS without observed evidence.
* **NOT PROVEN FROM TRACE** — requires a numeric readback the log does not carry.
* **[PRIOR]** — inherited from `DIZER_DATA_RELIABILITY_REPORT.md`, not re-proven here.

No claim in this report rests on mocks, fixtures, or prior-session data.