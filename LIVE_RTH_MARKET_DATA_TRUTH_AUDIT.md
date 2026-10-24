# LIVE RTH MARKET-DATA TRUTH AUDIT

**Status: `BLOCKED` — the mission's precondition (US RTH) did not exist.**
This session produced **no RTH evidence**. It produced a small amount of valuable **non-RTH
live-provider** evidence, which is recorded separately and never presented as RTH truth.

**No production behaviour was changed during this run.** No fix, no retry change, no restart of
OpenD by this audit. `git` state unchanged from the start of the run; last commit still `ea42b9b`.

Evidence labels used throughout:
`[LIVE PROVIDER]` · `[RUNNING APPLICATION]` · `[DETERMINISTIC TEST]` · `[CODE INSPECTION]` ·
`[BLOCKED]` · `[NOT TESTED]`

---

## SESSION

| Field | Value |
|---|---|
| Attempt window | **Sat 2026-10-03, 04:51 → 05:15 ET** (08:51 → 09:15 UTC; 16:51 → 17:15 local, UTC+8) |
| Local timezone | UTC+8 (`DayOfWeek` = `Saturday`, independently confirmed) |
| **RTH status** | **`BLOCKED` — weekend.** No US equity session exists: no RTH, no extended hours |
| Next RTH | **Mon 2026-10-05 09:30 ET** (2d 4h 36m after the attempt) |
| Symbols exercised | **SPY only** (probe default). AAPL / MSFT / small-cap **`NOT OBSERVED`** |
| Webull environment | `WEBULL_ENV` key present in `.env` (value not read). **Webull not exercised at all** |
| OpenD local endpoint | `127.0.0.1:11111` (pid 5464) `[LIVE PROVIDER]` |
| **Moomoo gateway IP** | **`170.106.48.163`** `[LIVE PROVIDER]` |
| Quote login state | `qot_logined=true`, `trd_logined=true` `[LIVE PROVIDER]` |
| Session generation | **`NOT OBSERVED`** — the D19 generation counter lives in the Tauri app (`client.rs::run_session`); the app was not running. `raw_probe` is a separate binary that reads `protocol.rs` directly |
| INIT handshake | `ret_type=0`, `server_ver=1011`, `keep_alive_interval=10s` `[LIVE PROVIDER]` |
| OpenD quota | `used_quota=18`, `remain_quota=82` `[LIVE PROVIDER]` |

### OpenD start provenance — stated precisely

OpenD was **down** (`port 11111 = 0`, 0 processes) when this run began, consistent with every
prior milestone. It was found **running** at local 16:59:55 (08:59:55 UTC) during the run.

**This audit never invoked `OpenD.exe`, `spawn_opend`, or any launch path.** No command in this
session started a process. Who or what started it is **`UNKNOWN`** (another agent or a manual
action is plausible; the working tree is shared and other agents are active). I initially tried to
infer ordering from `$PID`, then corrected that: `$PID` was only *this command's* PowerShell
process and proves nothing about session ordering. Only the two facts above are asserted.

### Deterministic baseline re-confirmed at run time `[DETERMINISTIC TEST]`

```
market-data suite        : 25 files passed / 1 skipped, 305 tests passed / 3 skipped
ticker_conformance       : ALL CHECKS PASSED   (D22 execution admission)
gateway_diag_conformance : ALL CHECKS PASSED   (D19 gateway provenance)
bars_scheduler_conformance: ALL CHECKS PASSED  (historical FAST/DEEP scheduler)
tsc (repo-wide)          : clean
```

This is the **floor** the live session must clear. It is not a substitute for it.

---

## HISTORICAL

`[LIVE PROVIDER]` — Moomoo US history responded correctly on a **closed** market.

```
[HIST:1m:SPAN]  SPY bars=4800  first=2026-09-28 04:01 ET  last=2026-10-02 20:00 ET
[HIST:1m]       SPY total=4800 latest_day=2026-10-02 day_count=960
                PRE=329  RTH=390  ATH=240
[GETKL:DAY]     SPY bars=10  first=2026-09-21  last=2026-10-02
                latest_OHLC=(770.58, 772.65, 767.145, 769.64, 46335295)
[GETKL:1m]      SPY bars=6
all requests    ret_type=0 err_code=0
```

| Property | Verdict |
|---|---|
| Moomoo 1m history returns full multi-session coverage with a PRE/RTH/ATH split | **`PASS` `[LIVE PROVIDER]`** |
| Moomoo daily history returns correct multi-day OHLCV | **`PASS` `[LIVE PROVIDER]`** |
| Provider provenance of bars intact (single source, Moomoo) | **`PASS` `[LIVE PROVIDER]`** |
| `firstPaintMs` / `deepCompleteMs` | **`NOT OBSERVED`** — app-side scheduler, app not running |
| FAST not blocked by DEEP; slow candidate does not delay winner | **`NOT OBSERVED`** |
| Late result does not steal ownership | **`NOT OBSERVED`** |
| No cross-symbol contamination | **`NOT OBSERVED`** (one symbol only) |
| No chart clear during healthy ownership | **`NOT OBSERVED`** |
| Manual pins / symbol-generation isolation / single-source ownership | **`NOT OBSERVED`** |

**Observation recorded, not repaired:** `[HIST:1m:HOURS] 04=59 05=60 06=60 … 19=60` — the 04:00 ET
hour holds **59** bars where every later hour holds 60. Cause not investigated (observation-only
run): plausibly a session half-open boundary, plausibly a provider gap. Flagged for the RTH session.

---

## 1M

**`BLOCKED` — no RTH.** Zero minute boundaries were crossed during live trading. The only 1m data
observed was a **replay of the prior session's final bars** (`bar_ts=2026-10-02 20:00 ET`), plus
pushes of the same already-closed bar:

```
[PUSH:KL:1m] SPY local=2026-10-03 09:12:57 bar_ts=2026-10-02 20:00:00 O=769.54 H=769.69 L=769.17 C=769.64 V=2433585 blank=false
[PUSH:KL:D]  SPY local=2026-10-03 09:12:57 bar_ts=2026-10-02 04:00:00 O=770.58 H=772.65 L=767.145 C=769.64 V=46335295 blank=false
```

forming update / minute close / next candle start / OHLC plausibility / volume progression /
duplicate minute / missing minute / future-dated candle: **`NOT OBSERVED`**.

No independent second provider was available to cross-check against, so no comparison was made and
**no averaging or merging occurred**.

---

## 10M

**`NOT OBSERVED`.** 10m derivation lives in `aggregateTo10m()` on the app side; the app was not
running. No native/synthetic second source was observed replacing it — but equally, no derivation
was observed at all. Nothing here may be called verified.

---

## VWAP

**`NOT OBSERVED`.** Requires the app's anchor logic (04:00 ET), PRE/RTH inclusion and canonical
bar input. No VWAP value was produced or inspected. Reporting "VWAP renders" would be exactly the
false verification this audit forbids.

---

## T&S

`[LIVE PROVIDER]` — but **n = 1**. This is the mandatory section, and the honest result is that a
single print **cannot** validate the composition finding.

```
[PUSH:TICK] SPY local=2026-10-03 09:12:57 provider=2026-10-02 20:00:00
            price=769.66 vol=52 type=Some("Automatch") seq=7692162732077875231
```

| Metric | Value |
|---|---|
| `rawTickerCount` | **1** |
| `EXECUTION` | **1** (`Automatch` = `ticker_type` 1) |
| `NON_EXECUTION` | **0** |
| `UNKNOWN` | **0** |
| `canonicalTapeCount` | **1** (would be) |
| `filteredCount` | **0** |
| `executionVolume` | **52** |
| Invariant `canonicalTapeCount == EXECUTION` | holds **trivially** at n=1 |

### `ticker_type == 0` monitoring — the headline caveat

> **The 79.4% `UNKNOWN` finding is NOT re-tested and NOT confirmed by this session.**
> This sample contains **zero** `ticker_type == 0` events, so it contributes **no** evidence about
> the UNKNOWN fraction. `UNKNOWN` remains `UNKNOWN` and is **not** relabelled as non-execution.

This is stated prominently because it is the single most likely misreading of this section: a
sample containing one `Automatch` and nothing else says nothing about whether 79% of a real RTH
stream is unclassifiable.

### Type-specific verification

| Type | Occurrences | Status |
|---|---|---|
| `AUTOMATCH` (EXECUTION) | 1 | admitted — correct |
| `ODD_LOT` (genuine sale) | 0 | **`NOT OBSERVED`** |
| `AVG_PRICE` (NON_EXECUTION) | 0 | **`NOT OBSERVED`** |
| `NONE_AUTOMATCH` (NON_EXECUTION) | 0 | **`NOT OBSERVED`** |
| `ticker_type == 0` (UNKNOWN) | 0 | **`NOT OBSERVED`** |

### New observability note `[LIVE PROVIDER]`

`SUB:T&S` returned `ret_type=0` and OpenD then **replayed the final print of the previous session
9.22 h after it occurred** (provider ts `2026-10-02 20:00 ET`, delivered `2026-10-03 05:12 ET`).

Admitting it is **correct** — it is a genuine `AUTOMATCH`. But it establishes a general hazard:
**"a print arrived" is not evidence that the market is live.** Any freshness or eligibility logic
keyed off trade arrival rather than provider timestamp will misreport a closed market as active.
Not fixed (observation-only).

---

## FORMING CANDLES

**`NOT OBSERVED`** — app not running.

The D22 guarantee (rejected ticker events do not change forming OHLC, do not add forming volume, do
not move canonical last, do not inflate trade-rate) remains **`[DETERMINISTIC TEST]` only**:
`MoomooExecutionIntegrity.test.ts` + the provider-boundary tests + 11 Rust conformance checks.
**Not upgraded to live.**

---

## L1

`[LIVE PROVIDER]` — snapshot only; no live updates (market closed).

```
[SNAP] SPY ret_type=0 err_code=0
       cur=769.64 bid=769.75(x160) ask=769.88(x40)
       high=772.65 low=767.145 last_close=763.99 vol=46335295 ts=2026-10-03 00:02:24
[PUSH:BASIC] count = 0
```

| Property | Verdict |
|---|---|
| Snapshot decodes with bid/ask/sizes/timestamp | **`PASS` `[LIVE PROVIDER]`** |
| Snapshot is not crossed (`bid 769.75 < ask 769.88`) | **`PASS` `[LIVE PROVIDER]`** |
| Snapshot high/low/volume agree with the daily bar (`772.65` / `767.145` / `46335295`) | **`PASS` `[LIVE PROVIDER]`** |
| Live quote updates during trading | **`NOT OBSERVED`** (`PUSH:BASIC = 0`, market closed) |
| Whether `last` is execution-derived; quote vs trade separation | **`NOT OBSERVED`** |
| Alpaca IEX value not masquerading as consolidated L1 | **`NOT OBSERVED`** — Alpaca not exercised |

**Disagreement recorded, not repaired:** snapshot `last_close=763.99` ≠ daily bar close `769.64`.
These are different fields (`last_close` vs `C`) and are most likely different sessions; no defect
is claimed. Recorded per the "record disagreements rather than repairing them" rule.

---

## L2

`[LIVE PROVIDER]` **negative result** — subscription accepted, zero depth data.

```
[SUB:L2]     SPY ret_type=0 err_code=0
[PUSH:DEPTH] count = 0
```

snapshot count / updates-per-sec / bid levels / ask levels / sorting violations / crossed books /
locked books / stale-side events: **`NOT OBSERVED`** — with zero depth pushes received, none of these
can be assessed. The 60-level entitlement, full-snapshot-replacement correctness and D4's
crossed-vs-locked distinction remain **`[DETERMINISTIC TEST]` only**.

---

## FRESHNESS

`[LIVE PROVIDER]` — this is the one section that produced a substantive, decision-relevant result.

| Source | Provider timestamp (ET) | Local receive (ET) | Age |
|---|---|---|---|
| Newest 1m bar | Fri 2026-10-02 20:00 | Sat 2026-10-03 05:12 | **9.22 h** |
| Ticker print | Fri 2026-10-02 20:00 | Sat 2026-10-03 05:12 | **9.22 h** |
| Snapshot | Fri 2026-10-02 20:02 | Sat 2026-10-03 05:12 | **9.19 h** |

Provider-data age on a closed market is ~9.2 h and is **directly measurable**. Good.

### NEW DEFECT — the provider's session phase does not reflect market closure

```
[GS] market_us=11  session=AFTER_HOURS   qot_logined=true  qot_svr_ip=Some("170.106.48.163")
```

**OpenD reported `AFTER_HOURS` at 05:12 ET on a Saturday, when no US equity session exists.**

`[LIVE PROVIDER]`. This is a real freshness/eligibility hazard, not a cosmetic one: `session_phase`
is derived from `GetGlobalState.market_us` and surfaces as `MoomooSessionPhase` in the snapshot. A
consumer that treats it as authoritative could believe an active extended session is running and
label a **9.2-hour-stale replay** as live.

The hazard is currently mitigated in practice by the provider's own timestamps being old — but the
phase field itself is misleading. **Not fixed** (observation-only). It must be checked during the
RTH session, where the same field will legitimately read `RTH`.

---

## D18

**`NOT OBSERVED LIVE`.** All four subscription types were accepted on a closed market:

```
[SUB:L1] ret_type=0   [SUB:T&S] ret_type=0   [SUB:L2] ret_type=0   [SUB:KL] ret_type=0
```

No `NOT_ELIGIBLE_THIS_SESSION` / session rejection occurred, so no provider-health, unrelated-capability
or historical-ownership behaviour was exercised. **Nothing was manufactured to provoke one.**

D18 remains **`[DETERMINISTIC TEST]` only** (15 tests + 3/3 mutations). **Not upgraded.**

---

## D21

**`NOT OBSERVED LIVE`.** OpenD remained up for the whole probe; no natural transport or provider
failure occurred. OpenD was **not** deliberately killed.

Deterministic coverage (18 tests + 3/3 mutations) is retained and **explicitly NOT upgraded** to
`LIVE VERIFIED`. That a faulted incumbent cannot reclaim ownership from historical delivery bonuses
is still an unproven-live property.

---

## D19 / OPEND

| Aspect | Status |
|---|---|
| `qot_svr_ip` carries a real upstream endpoint | **`PASS` `[LIVE PROVIDER]`** — `170.106.48.163` |
| Quote login state observable | **`PASS` `[LIVE PROVIDER]`** — `qot_logined=true` |
| Real quota headroom observable | **`PASS` `[LIVE PROVIDER]`** — used 18 / remain 82 |
| `client.rs` plumbing (gateway change events, failure provenance, bounded T±30s timeline, rolling request counters, session generation) | **`NOT OBSERVED`** — that code is in the **Tauri app**, which was not running. `raw_probe` reads `protocol.rs` directly and never touches the D19 module |
| `OPEND_GATEWAY_CHANGED` | **`NOT OBSERVED`** — a single observation cannot show a rotation |
| `Network interruption` / failure provenance lines | **`NOT OBSERVED`** — no failure occurred |
| Session generation | **`NOT OBSERVED`** — app-side |

**Endpoint set now observed: FOUR.** Prior audit documented `49.51.78.184`, `43.153.233.241`,
`49.51.78.96`. This session adds **`170.106.48.163`** `[LIVE PROVIDER]`, confirming endpoint
rotation is real and ongoing. D19's premise holds; its instrumentation remains untested at runtime.

**Quota threshold context (recorded, not tuned):** a full SPY 1m + daily bootstrap consumed
**18 of 100** quota units. D19's `DEFAULT_QUOTA_HYPOTHESIS_THRESHOLD = 60` is therefore ~3.3× one
full bootstrap. Per the D19 brief this must be re-derived from observed behaviour and **must not** be
tuned until a verdict appears. No provider limit was approached.

---

## WEBULL

**`SANDBOX — NOT REALTIME AUTHORITY`.**

Webull was **not exercised at all** in this run (no requests issued, no data pulled), so its
current staleness is **not measured** here and must not be inferred from this report.

**Production Webull remains `BLOCKED`** until valid production credentials exist. Stale sandbox
Webull must not be used as evidence that Moomoo is wrong — and equally, nothing in this session
establishes anything about Webull.

---

## D1 LOGGING

**`NOT TESTED`.** The Tauri app was not running, so `rtLog` volume, event-loop responsiveness,
`settleMs` / `firstResponse`, and chart-bars-after-seed are all unmeasurable.

The required controlled comparison with `rtLog` fully disabled was **not performed** and must not be
run outside a real RTH window. **No claim is made that logging was the root cause of the prior
23 s+ stalls.** That remains open.

---

## CROSS-PROVIDER DISAGREEMENTS

**None measurable.** Only Moomoo was exercised. Webull and Alpaca issued zero requests, so no
cross-provider comparison was possible, and per instruction **no averaging or merging occurred**.

Intra-Moomoo observations recorded without repair:
1. snapshot `last_close=763.99` vs daily bar close `769.64` (likely different fields/sessions).
2. `04:00 ET` hour holds 59 one-minute bars where later hours hold 60.

---

## NEW DEFECTS

| # | Finding | Evidence | Severity | Status |
|---|---|---|---|---|
| **ND1** | **Provider session phase reports `AFTER_HOURS` while the market is closed (weekend).** A consumer trusting `session_phase` could label a 9.2 h-stale replay as live. | `[LIVE PROVIDER]` | **P2** | **NOT FIXED** (observation-only) |
| **ND2** | `SUB:T&S` replays the previous session's final print ~9.2 h late. Trade *arrival* is not evidence the market is *live*. | `[LIVE PROVIDER]` | P3 (observability) | **NOT FIXED** |
| **ND3** | 1m history shows 59 bars in the 04:00 ET hour vs 60 in later hours. | `[LIVE PROVIDER]` | P3 | **NOT INVESTIGATED** — half-open boundary vs provider gap undetermined |
| — | Fourth gateway endpoint `170.106.48.163` observed. Not a defect; expands the known set and confirms rotation. | `[LIVE PROVIDER]` | info | recorded |

No existing defect from D1–D22 was observed to regress.

---

## LIVE-VERIFIED CLAIMS

Only these are supported by captured provider data from this session:

1. OpenD handshake and quote login establish normally on this machine
   (`ret_type=0`, `qot_logined=true`, `trd_logined=true`, `server_ver=1011`). `[LIVE PROVIDER]`
2. Moomoo US 1m history returns full multi-session coverage with a PRE/RTH/ATH split
   (SPY 4800 bars, `PRE=329 RTH=390 ATH=240`). `[LIVE PROVIDER]`
3. Moomoo daily history returns correct multi-day OHLCV. `[LIVE PROVIDER]`
4. All four Moomoo subscription types (L1 / T&S / L2 / KL) are accepted. `[LIVE PROVIDER]`
5. Moomoo security snapshots decode with coherent OHLCV consistent with the daily bar, and are not
   crossed. `[LIVE PROVIDER]`
6. `GetGlobalState.qot_svr_ip_addr` genuinely carries the upstream quote endpoint
   (`170.106.48.163`) — the D19 premise is factually confirmed at the protocol level. `[LIVE PROVIDER]`
7. OpenD quota headroom is observable (`used 18 / remain 82`), so request-rate correlation against
   a real quota is feasible. `[LIVE PROVIDER]`
8. Provider-data age on a closed market is ~9.2 h and is directly measurable. `[LIVE PROVIDER]`
9. One genuine `AUTOMATCH` print was classified `EXECUTION` — n=1, consistent with D22 but **not
   evidence for the UNKNOWN composition**. `[LIVE PROVIDER]`

---

## STILL ONLY DETERMINISTIC

**Everything else.** Explicitly **not** live-verified:

| Area | Evidence class |
|---|---|
| D18 session/error semantics (provider stays healthy, unrelated capabilities healthy, owner does not surrender) | `[DETERMINISTIC TEST]` only |
| D20 1m failure capability attribution | `[DETERMINISTIC TEST]` only |
| D21 fault routing (faulted incumbent cannot reclaim ownership) | `[DETERMINISTIC TEST]` only |
| D22 T&S execution admission — **including the 79.4% UNKNOWN composition** | `[DETERMINISTIC TEST]` only |
| D19 `client.rs` plumbing — gateway change events, failure provenance, bounded timeline, rolling request counters, session generation | `[CODE INSPECTION]` + `[DETERMINISTIC TEST]` |
| FAST/DEEP scheduler — `firstPaintMs`, `deepCompleteMs`, classing, cancellation, in-flight revalidation | `[DETERMINISTIC TEST]` only |
| Historical ownership, manual pins, symbol-generation isolation, single-source provenance | `[DETERMINISTIC TEST]` only |
| 1m forming-candle behaviour, minute boundaries | `[NOT OBSERVED]` |
| 10m derivation via `aggregateTo10m()` | `[NOT OBSERVED]` |
| VWAP anchor/PRE/RTH inclusion, numerical cross-check | `[NOT OBSERVED]` |
| L2 — 60 levels, sorting, crossed vs locked, snapshot replacement | `[NOT OBSERVED]` |
| D1 logging retest (`settleMs`, `firstResponse`, `rtLog`-disabled comparison) | `[NOT TESTED]` |
| Alpaca path | `BLOCKED` (known `406`/`401`) |

---

## BLOCKED

1. **The entire RTH mission** — weekend. Next window **Mon 2026-10-05 09:30 ET**.
2. **All app-side runtime verification** — the Tauri app was not running, so every property that
   lives in `MarketDataSubscriptionManager`, `AutoDataRouter`, `providerHealth`, the 10m/VWAP code
   and the D19 wiring has **zero** runtime evidence.
3. **Webull** — `SANDBOX — NOT REALTIME AUTHORITY`; not exercised; production creds still absent.
4. **Alpaca** — not exercised; known connection-limit/auth failures.
5. **Independent second provider for cross-checking 1m bars** — none available.

---

## OVERALL

**Not "all green".** The market-data architecture is **unverified at runtime** for every property
that matters most.

**Live-verified (9 claims):** OpenD handshake + quote login; Moomoo 1m multi-session history with
PRE/RTH/ATH split; Moomoo daily history; all four subscriptions accepted; non-crossed snapshot
consistent with the daily bar; `qot_svr_ip_addr` carrying a real rotating endpoint; observable
quota headroom; measurable ~9.2 h staleness on a closed market; one `AUTOMATCH` classified
`EXECUTION`.

**Not verified at runtime — the entire behavioural core:** D18 session semantics, D20 capability
attribution, D21 fault routing, **D22's UNKNOWN composition (79.4%)**, all D19 client-side
instrumentation, FAST/DEEP scheduling, historical ownership and manual pins, 1m forming candles,
10m derivation, VWAP, L2 depth handling, and the D1 logging retest.

The deterministic suite is green and the fixes are mutation-tested, but **a deterministic PASS is
not evidence that the system works under a live market.** Every one of those properties currently
rests on tests plus inspection alone. Three new findings (**ND1**–**ND3**) were captured live and
**none were fixed**, per the observation-only rule.

The single most important thing this session established is a risk to the *next* session: **the
provider's session phase can read `AFTER_HOURS` when no market exists, and a T&S subscribe can
replay a 9.2-hour-old print.** Any Monday measurement that trusts trade arrival or `session_phase`
over provider timestamps could conclude the feed is live when it is not.

---

## NEXT

**Run the real session Monday 2026-10-05 09:30 ET with the Tauri app running — and make
"can the system tell live from stale?" its first gate.**

This is supported directly by this session's evidence: ND1 and ND2 show the provider will hand
Dizer data that *looks* live on a closed market, so the RTH run must first prove that provider
timestamps (not trade arrival, not `session_phase`) drive freshness and eligibility labels — and
that a stale replay is classified stale. Without that gate, a green RTH run could still be
measuring stale data.

Concretely, in that order:

1. Launch the Tauri app (not `raw_probe`) with OpenD already up, and confirm `qot_svr_ip`,
   `sessionGeneration` and D19 rate counters populate at runtime — closing the largest
   instrumentation gap identified here.
2. Verify freshness/eligibility labelling on a known-stale replay before trusting any live metric.
3. Then run the full §1–§15 battery, with a **long T&S capture** — it is the only way to resolve
   whether the 79.4% `UNKNOWN` fraction is real, and nothing else in the backlog matters more for
   tape integrity.
4. Carry **ND1** into that session as an explicit check (is `session_phase` trustworthy *during*
   RTH?) and triage ND3's 59-vs-60 bar gap.

**Do not build endpoint failover.** D19 remains deterministic-only, and no evidence from this
session justifies changing retry, restart or routing behaviour.