# MARKET_DATA_INTEGRITY_AUDIT.md

**Dizer Trader — market-data integrity audit + provider research**

- **Date:** 2026-10-02
- **Live capture window:** 2026-10-01 13:21–13:56 ET (regular trading hours, market open)
- **Scope:** provider → transport → parser → normalization → manager → store → consumer, all three providers
- **Tree state:** uncommitted shared tree, last commit `ea42b9b`, 137 changed files, multiple agents active. No reset/revert/stash/clean/commit/push performed.

## Evidence legend

| Tag | Meaning |
|---|---|
| `[LIVE PROVIDER]` | Actual provider bytes captured from a real connection |
| `[RUNNING APPLICATION]` | Observed in the launched Paper Party app |
| `[DETERMINISTIC TEST]` | Automated test, reproducible, not live proof |
| `[CODE INSPECTION]` | Read from source; no execution evidence |
| `[OFFICIAL DOCUMENTATION]` | Vendor documentation |
| `[NOT TESTED]` | Not exercised |
| `[BLOCKED]` | Could not be exercised; reason given |

---

# 1. Executive verdict

**The stack is not currently trustworthy for automated trading research, and the reason is not the providers — it is Dizer's own instrumentation.**

Three findings dominate:

1. **The diagnostic logging starved the app's event loop and destroyed historical loading.** `[RUNNING APPLICATION]` In a 23-minute RTH run the render-path logger emitted 48,517 `boundary-9.render` lines / **25.4 MB**. In the same run the historical fast-paint race overshot its hard `2 × 4000 ms` cap with `settleMs` of **22,351 / 23,141 / 59,985 ms**, settled **0 of N** probes, and reported `firstResponse=[]` — so history the backend had **genuinely fetched in 2.7–6.3 s** was **discarded**, and the chart was left with 4 live bars. `boundary-10.l2_provider` `ageMs` grew monotonically to **1,117,731 ms (18.6 minutes)** while `provider_ts` advanced in real time, i.e. the log stream itself was emitted 18.6 minutes behind reality. **This single defect caused the 1-minute chart to be empty during RTH.**

2. **Webull is running against the SANDBOX environment, and its M1 history is stale for 6 of 7 tested symbols.** `[LIVE PROVIDER]` `.env` contains `WEBULL_ENV = sandbox`, so the app talks to `api.sandbox.webull.com`. Measured staleness of the newest Webull M1 bar at 13:28–13:29 ET: SPY current, AAPL **8h20m**, MSFT **8h25m**, SOFI **8h29m**, AMC **~19.6h**, PLUG **~18h**, SNDL **~27.6h**. Every architectural claim that "Webull provides useful independent history" has been resting on sandbox data.

3. **59.4% of Moomoo's Ticker pushes are not trade executions, and Dizer presents them as tape prints.** `[LIVE PROVIDER]` Of 1,380 SPY Ticker records: 820 (59.4%) carry `volume=0`; 1,024 carry no `dir` type, of which 80% are zero-volume. Moomoo's own `ticker_type` enum (`src-tauri/src/moomoo/protocol.rs:59-95`) explicitly distinguishes `AUTOMATCH` from `NONE_AUTOMATCH`. The running app renders these on the tape as `sz=0` prints.

**What is genuinely trustworthy:** Moomoo 1-minute historical bars (verified 5,363 bars with a complete PRE/RTH split and no duplicates); **Moomoo ATH data — now live-verified with the correct `session=AFTER_HOURS` and a full-day volume of 47,686,762 SPY shares**; symbol identity across all three providers; the historical ownership anti-flap architecture (it behaved correctly under real fault); 10m derivation from genuine 1m; DAILY caching; bar ordering (normalized ascending in TS, so Webull's descending wire order is not a defect); provenance preservation on bars (never merged).

**What is not trustworthy:** anything depending on app responsiveness during RTH (broken by #1); Webull history (broken by #2); the T&S tape as a record of executions (broken by #3); "VWAP" as a label (it is a typical-price approximation); the depth-age signal (measuring logging lag, not market staleness); **Moomoo's ATH/OVERNIGHT session robustness — subscriptions and history calls fail with session-scoped and network errors, and a subscription rejection can make Moomoo surrender canonical ownership (D18)**; **the Moomoo quote gateway is load-balanced and an endpoint can go bad without Dizer noticing (D19)**; Alpaca DAILY volume if ever promoted (it is IEX-only, ~3.2% of consolidated).

---

# 2. Current provider capability matrix

`[LIVE PROVIDER]` unless noted.

| | **Moomoo/OpenD** | **Webull (sandbox)** | **Alpaca (free IEX)** |
|---|---|---|---|
| Endpoint | `127.0.0.1:11111` | `api.sandbox.webull.com` | `data.alpaca.markets` |
| Login | interactive (blocks automation) | app key/secret | key/secret |
| L1 quote | ✅ real-time | ✅ real-time | ✅ real-time |
| **Quote venue class** | **Nasdaq Basic + TotalView + NYSE ArcaBook** `[OFFICIAL DOCUMENTATION]` | **unknown / not established** `[NOT TESTED]` | **IEX only** `[LIVE PROVIDER]` (`feed=iex`, all trades `ex=V`) |
| Consolidated NBBO? | ❌ **NO** — partial venue set | ❌ **NOT ESTABLISHED** | ❌ **NO** — IEX only |
| Bid/ask sizes | ✅ | ✅ | ✅ (see defect D7) |
| Trades / T&S | ✅ but **mixed record types** | ✅ | ✅ |
| Trade exchange | ❌ **NOT SUPPLIED** `[CODE INSPECTION]` | ✅ (`N`, `B` = venue codes) | ✅ (`V` = IEX, all symbols) |
| Trade conditions/type | ✅ `ticker_type` enum | ✅ `side` | ✅ `conditions` |
| Trade sequence | ✅ **strictly monotonic** | ✅ | ✅ `sequence_number` |
| Historical 1m | ✅ **5,363 bars, clean** | ⚠️ **descending + stale** | ✅ ascending, but thin |
| DAILY | ⚠️ **not delivered** (channel-filtered) | ✅ 400 bars | ✅ 251 bars, **IEX volume** |
| PRE | ✅ 329 bars | ⚠️ | ⚠️ |
| RTH | ✅ 234 bars | ⚠️ | ⚠️ |
| ATH | **0 bars at 13:23 ET** (session not started) | ⚠️ | ⚠️ |
| L2 depth | ✅ **30 levels/side as configured** (60 available) | ❌ | ❌ |
| Per-level order count | ✅ `order_count` parsed | ❌ | ❌ |
| **L3 / MBO order IDs** | ❌ **NOT AVAILABLE for US** `[OFFICIAL DOCUMENTATION]` | ❌ | ❌ |
| WebSocket | ✅ gateway | ✅ MQTT | ⚠️ **failing** (`406 connection limit exceeded`) |
| Subscription quota | capital-gated 100–2,000 | 30/60s (sandbox tier) | 200 rpm |

**Critical architectural consequence:** *no provider in this stack supplies consolidated NBBO.* Moomoo covers 2 venue families, Alpaca covers 1 exchange, Webull's venue class is undocumented. The existing decision "Alpaca IEX must not become canonical intraday" is **correct and now quantitatively justified** (see §4).

---

# 3. Field provenance map

Every row: original provider field → parser → normalized field → consumer → provenance preserved → fallback → risk.

### 3.1 Last / bid / ask / sizes

| Field | Source | Parser | Normalized | Consumers | Provenance | Fallback | Risk |
|---|---|---|---|---|---|---|---|
| Moomoo last | `BasicQot.cur_price` (field 9) | `parse_basic_qot` `protocol.rs:464` | `MoomooQuote.last` | L1 UI, tape, bars | ✅ | none | Low |
| Moomoo bid/ask | `BasicQot` fields 6/7 | same | `bid`/`ask` | L1 UI, L2 seeding | ✅ | none | **Bid/ask come from a one-shot warm snapshot unless ORDER_BOOK is subscribed** — if depth is off, L1 bid/ask is effectively static from boot `[CODE INSPECTION]` |
| Moomoo bidSz/askSz | `BasicQot` | same | `bidSize`/`askSize` | L1 UI | ✅ | none | Low |
| Webull bid/ask | snapshot + quote stream | `webull/client.rs` | `quote.bid`/`ask` | L1 UI | ✅ | none | Venue class unknown |
| Alpaca bid/ask | `/v2/stocks/{s}/quotes` | `alpaca/client.rs` | `bid`/`ask` | L1 UI | ✅ `feed` stamped | none | **IEX only** |

### 3.2 Timestamps

| Field | Source | Risk |
|---|---|---|
| Moomoo provider ts | `BasicQot.update_timestamp` (epoch **seconds**), `OrderBook.svr_recv_time_timestamp`, `Ticker.timestamp` | **All epoch SECONDS, not ms** — documented at `raw_probe.rs:56-58`. A ms/ms assumption would render everything 1970-stale `[CODE INSPECTION]` |
| Local receive ts | `Date.now()` | **Local machine clock is ~6–7 s BEHIND both Moomoo and Webull** (§4.3) |
| Alpaca bar ts | `t=2026-10-01 04:00:00Z` | **Session-open stamped, not midnight** — consistent across all three providers, so ET bucketing is correct |

### 3.3 T&S

| Field | Source | Parser | Normalized | Provenance | Risk |
|---|---|---|---|---|---|
| Moomoo trade px | `Ticker.price` (field 4) | `parse_ticker_s2c` `protocol.rs:610` | `MoomooTrade.price` | Tape, `lastTradeSize` | ✅ raw |
| Moomoo trade size | `Ticker.volume` | same | `MoomooTrade.size` | Tape | ✅ **see D22 — gated on `ticker_type`; excluded events split 2.4% proven non-execution / 79.4% UNKNOWN** |
| Moomoo type | `Ticker.dir` | `ticker_type_name` `protocol.rs:77-95` | `MoomooTrade.direction?: number` | **preserved but not surfaced** | ⚠️ **the discriminator exists and no consumer uses it** |
| Moomoo seq | `Ticker.seq` | same | preserved | Tape | ✅ **1,289 seqs, 0 non-increasing transitions** |
| Moomoo exchange | **NOT PRESENT** | — | — | — | ❌ **cannot attribute a print to a venue** |
| Webull exchange | TICK `side` (`N`, `B`) | — | preserved | Tape | ⚠️ field named `side` but carries venue codes — **naming is misleading** |
| Alpaca exchange | trade `ex` (`V` = IEX) | — | preserved | Tape | ✅ |

### 3.4 Historical bars

| Field | Source | Parser | Normalized | Risk |
|---|---|---|---|---|
| Moomoo 1m | `KLine{time,is_blank,high,open,low,close,volume,turnover,timestamp}` `protocol.rs` | `parse_kl_s2c`, `history_kl_1m` `client.rs:1933` | `MoomooBar` | ✅ **verified genuine** |
| **Moomoo `turnover`** | `KLine.turnover` | parsed in Rust | **NEVER PROPAGATED** | ⚠️ **a genuine VWAP input is discarded** (§9) |
| Webull 1m | REST M1 | `webull/client.rs` | `CandleBar` | ⚠️ descending + stale (D2) |
| Alpaca 1m | REST `/bars` | `alpaca/client.rs` | `CandleBar` | ✅ `ascending_sort=true` verified |
| **`bar.vwap`** | **no provider ever sets it** | — | `vwap: bar.vwap ?? undefined` ×3 | ⚠️ **always `undefined`** → VWAP always falls back (§9) |

### 3.5 L2 depth

| Field | Source | Parser | Risk |
|---|---|---|---|
| Level price/size | `OrderBook{price,volume,order_count}` fields 1/2 | `parse_order_book` | ✅ genuine |
| Level order count | field 3 | same | ✅ **genuinely parsed, rarely surfaced** |
| Depth ts | `svr_recv_time_timestamp` | — | ⚠️ HK-only per vendor docs; may be 0 for US |
| Level count | — | — | ⚠️ **30 configured; 60 entitled** |

### 3.6 Defaults that can fabricate

| Location | Code | Risk |
|---|---|---|
| `MoomooMarketDataProvider.ts:824` | `const lastSize = state.lastTradeSize ?? 0;` | ⚠️ **absence becomes a real-looking `0`** — indistinguishable from a genuine zero-size print |
| `MoomooMarketDataProvider.ts:828-829` | `changeAmount = previousClose > 0 ? last - previousClose : 0` | ✅ guarded |
| `MoomooMarketDataProvider.ts:840` | `volumeToday: dailyBar ? dailyBar.volume : 0` | ⚠️ **DAILY is channel-filtered → always 0** — a real-looking zero |
| `protocol.rs` `parse_k_line` | all fields init to `0`/`0.0` | ⚠️ parse failure and genuine zero are indistinguishable |

**No fabricated T&S, no synthesized L2, and no averaging of conflicting prices was found anywhere.** `[CODE INSPECTION]` The "never fabricate" rules are genuinely honoured.

---

# 4. L1 findings

### 4.1 Simultaneous cross-provider comparison `[LIVE PROVIDER]`

Captured 2026-10-01 ~13:28–13:30 ET, market open:

| Symbol | Webull bid/ask | Alpaca IEX bid/ask | Webull spread | IEX spread | Moomoo (13:23) |
|---|---|---|---|---|---|
| SPY | 763.72 / 763.73 | 763.54 / 763.65 | **0.01** | **0.11** | 763.36 / 763.39 |
| AAPL | 328.90 / 328.94 | 328.90 / 328.93 | 0.04 | 0.03 | — |
| MSFT | 514.74 / 514.82 | 515.00 / 515.37 | **0.08** | **0.37** | — |
| SNDL | 1.26 / 1.27 | 1.26 / 1.27 | 0.01 | 0.01 | — |
| AMC | 2.77 / 2.78 | 2.77 / 2.78 | 0.01 | 0.01 | — |
| PLUG | 1.91 / 1.92 | 1.91 / 1.92 | 0.01 | 0.01 | — |
| SOFI | 15.91 / 15.92 | 15.92 / 15.93 | 0.01 | 0.01 | — |

**Findings:**

- **Alpaca IEX is materially wider than the alternatives on the two most liquid names** — SPY 11× wider (0.11 vs 0.01), MSFT 4.6× wider (0.37 vs 0.08). This is the quantitative justification for the existing "Alpaca IEX must not become canonical intraday" rule. **The existing decision is vindicated by measurement.**
- No crossed quotes observed on any provider. `[LIVE PROVIDER]`
- No averaging is performed; each provider is preserved independently. `[CODE INSPECTION]` ✅

### 4.2 Moomoo L1 bid/ask origin — a latent integrity risk

`[CODE INSPECTION]` Moomoo's `BasicQot` snapshot is taken **once at subscribe time** (`subscribe()` → `modify_subscription(symbol, depth=false, ...)`). Bid/ask then only refresh if the ORDER_BOOK subscription is active. Live capture shows the app does receive depth pushes, so L1 is being refreshed in practice — **but this is an implicit coupling, not a guarantee.** If depth subscription is ever rejected (`depthSubErrors` exists precisely because it can be), L1 bid/ask would silently freeze at boot values while still rendering as live. **Recommend making L1 freshness explicitly depend on an observed update, not on subscription success.**

### 4.3 Local clock is ~6–7 s behind both providers `[LIVE PROVIDER]`

Two **independent** providers agree against the local clock:

- Moomoo `server_time_ms=2026-10-01 17:23:35` when local was `17:23:28` → **+7 s**
- Moomoo L2 `age_seconds=-6.317` (negative age = provider ahead)
- Webull tick `ts=13:29:16` when local receive was `17:29:09` → **+7 s**

Because two independent sources agree, the correct conclusion is **the local machine clock is ~7 s slow**, not that the providers are wrong. Consequence: every `Date.now()`-based staleness computation in Dizer is ~7 s optimistic. Combined with `STALE_AFTER_MS` windows this is currently benign, but it means freshness thresholds are effectively 7 s looser than written, and any future sub-10-second freshness gate would be unsound.

### 4.4 Alpaca streaming is currently broken `[LIVE PROVIDER]`

```
[stream] auth accepted (success) (feed=iex) session_phase="REGULAR"
[stream] subscribe sent for 7: [...]
[stream] ERROR code=406 msg=connection limit exceeded
[stream] ERROR code=401 msg=not authenticated
[stream] read error: WebSocket protocol error: Connection reset without closing handshake
```

Auth succeeded, then the connection was rejected and reset. **Alpaca's websocket — the basis for its "monitoring/price signals" role — is not usable in this environment right now.** Cause not determined (`[NOT TESTED]`).

---

# 5. T&S findings

### 5.1 What `volume == 0` actually means — resolved `[LIVE PROVIDER]` + `[CODE INSPECTION]`

Full cross-tabulation of 1,380 SPY Ticker pushes during RTH:

| `dir` type | Records | `volume == 0` | `volume > 0` | mean nonzero size |
|---|---|---|---|---|
| `None` (no recognised type) | **1,024** | **820 (80.1%)** | 204 | — |
| `Some("Automatch")` | 234 | 0 | **234 (100%)** | 60.9 |
| `Some("AvgPrice")` | 31 | 0 | **31 (100%)** | — |
| unparsed (probe-summarised) | 91 | — | — | — |

Samples:
```
NONE0  price=763.328  vol=0   type=None            seq=7691751360110264337
NONE0  price=763.322  vol=0   type=None            seq=7691751360110264342
NONEN  price=763.33   vol=5   type=None            seq=7691751360110264341
AUTO   price=763.3199 vol=100 type=Some("Automatch") seq=7691751368700198927
AVG    price=763.2846 vol=74  type=Some("AvgPrice")  seq=7691751364405231626
```

Moomoo's documented `ticker_type` enum (`protocol.rs:59-95`) contains `AUTOMATCH`, `LATE`, **`NONE_AUTOMATCH`**, `BULK`, `AUCTION`, `EXTENDED_TRADING_HOURS`, `AVG_PRICE`, `CROSS_MARKET`, `MARKET_CENTER_OPEN_PRICE`, `MARKET_CENTER_CLOSE_PRICE`, `PRIOR_REFERENCE_PRICE`, `DELAY`, `NEXT_DAY`, `OVERSEAS`.

**Conclusion:** the Ticker channel is **multiplexed and is not a pure trade tape**. It carries genuine executions (`Automatch`), indicative/statistical records (`AvgPrice`), session-reference prints (open/close/cross/prior-reference), and a large class of untyped records that are predominantly zero-volume. `NONE_AUTOMATCH` exists in the vendor's own enum specifically to mark a non-match.

**`volume == 0` therefore means "this record is not a trade execution."** It does not mean "a trade of zero shares." The evidence is: 100% of recognised execution records carry positive size; 80% of untyped records carry zero; zero-volume records are interleaved in the same strictly-monotonic sequence space as real trades, so they occupy sequence numbers but are not executions.

**These records were NOT filtered merely for looking wrong** — they were classified against the provider's own documented enum, as required.

### 5.2 The actual defect: the discriminator exists and is unused `[RUNNING APPLICATION]`

`MoomooTrade.direction?: number` is preserved verbatim (`types.ts:119-120`), and `MoomooMarketDataProvider.ts:760,768` forwards `trade.size` with no classification. The tape therefore renders non-executions as prints:

```
[boundary-9.ts_ui] prints=50 rows=50 latest=SPY px=764.966 sz=0 src=Moomoo/OpenD
```

**59.4% of what the tape shows as trades are not trades.** This is the single most misleading surface in the app: it looks authoritative and is silently wrong. Nothing is fabricated — but truthfulness of *labelling* is violated.

### 5.3 Genuine T&S integrity properties confirmed `[LIVE PROVIDER]`

- **Sequence numbers are real and perfectly ordered**: 1,289 sequences, **0 non-increasing transitions**, span 257,698,037,750. Out-of-order and duplicate detection are therefore *possible* for Moomoo — the raw material for real T&S validation exists.
- **Moomoo supplies no trade exchange**, so prints cannot be venue-attributed. `[CODE INSPECTION]`
- Webull supplies venue codes (`N`, `B`); Alpaca supplies `ex=V` (IEX) on every symbol.
- **No fake T&S is derived from quotes anywhere** — confirmed by inspection of all three providers and the manager. ✅

### 5.4 T&S buffer is replaced, not merged, on provider change `[RUNNING APPLICATION]`

```
prints=250 rows=250 ... src=Moomoo/OpenD
prints=250 rows=1   ... src=Webull
```
The Moomoo prints were **discarded**, not merged. This correctly satisfies "never merge" — but it means **the tape is destroyed on every provider ownership change**, which is a usability and continuity defect worth noting.

---

# 6. L2 findings

### 6.1 Snapshot semantics and sorting are correct `[LIVE PROVIDER]`

Raw SPY capture, 421 L2 messages in 60 s:
```
SPY: KL1m=278 KLD=287 L1=303 L2=421 SNAP=1 TICK=1754
last L2 provider_ts=2026-10-01 17:24:41 sorted_updates=421/421
     latest_uncrossed=true latest_best_bid=Some((763.43, 2)) latest_best_ask=Some((763.44, 745))
```
- **421/421 messages arrived correctly sorted** — descending bids, ascending asks. No normalisation artefact introduced duplicates or misordering.
- Depth reached **120 levels per side** at the protocol level.
- **Only 1 snapshot for 421 messages**, consistent with incremental deltas applied to a bootstrapped book.

### 6.2 Dizer only requests 30 levels of the 60 it is entitled to `[LIVE PROVIDER]` + `[OFFICIAL DOCUMENTATION]`

Live app: `bidLevels=30 askLevels=30` on every sample, across SPY/AAPL/MSFT. Futu documentation states US LV2 entitlement is **60 levels**. **Dizer is discarding half its paid-for depth.** Zero-risk improvement: request 60.

### 6.3 "Crossed book" is partly a detection bug `[RUNNING APPLICATION]` + `[CODE INSPECTION]`

`MoomooMarketDataProvider.ts:813` computes:
```ts
crossed = bestBid.price >= bestAsk.price
```
This flags a **locked** book (`bid == ask`, zero spread) as *crossed*. The sampled "crossed" instances were all exactly locked on **SPY**:
```
n=100 sym=SPY bestBid=764.8x90  bestAsk=764.8x125  crossed=true
n=250 sym=SPY bestBid=764.66x40 bestAsk=764.66x220 crossed=true
```
A locked SPY book is anomalous but is a **different condition** from a crossed book, and conflating them corrupts the anomaly signal that Phase 13 depends on. 8/75 samples (10.7%) flagged `crossed=true`.

### 6.4 The previously-reported "frozen MSFT ask" — NOT reproduced, and the depth-age signal is invalid `[RUNNING APPLICATION]`

The user reported previously seeing MSFT crossed books with a frozen ASK. In this run:

- Every logged depth sample had **fresh, moving, internally consistent two-sided books** for SPY, AAPL and MSFT: `515.73x123/515.91x5`, `515.78x22/515.85x2`, `515.78x40/515.88x80`, `516.28x50/516.4x41`, `516.32x1/516.38x400`. **No frozen side observed.**
- `ageMs` grew monotonically to **1,117,731 ms**. This initially looks like catastrophic depth staleness — but `provider_ts` advanced in exact lockstep with wall time throughout. **This is the logging lag from defect D1, not market staleness.** The depth data itself was current.

**Conclusion: the depth-age metric is currently measuring the logger, not the feed.** Until D1 is fixed, no depth-staleness conclusion can be drawn from the app. `[LIVE PROVIDER]` from the direct probe, which bypasses the app entirely, L2 was healthy at `rate=6.900/s` with `age_seconds=-6.317`.

### 6.5 L2 update rate is low for SPY `[LIVE PROVIDER]`

Direct probe measured **6.9 L2 messages/second** on SPY, the most liquid ETF in the US market. Genuine consolidated MBP for SPY is an order of magnitude faster. This is consistent with a partial venue set (Nasdaq + ArcaBook) rather than full consolidated MBP. **Not a defect — a scope statement.** Dizer's L2 is "two-venue aggregated depth," not consolidated depth.

### 6.6 Order counts are parsed but not surfaced `[CODE INSPECTION]`

`OrderBook.order_count` (protobuf field 3) is genuinely parsed. It is available as a per-level discriminator and is currently unused by consumers — a missed opportunity for anomaly detection (a level whose order count collapses while size holds is a tell).

---

# 7. L3 / MBO findings — the honest answer

### 7.1 What Dizer has today

```
CURRENT DIZER:
L1 = consolidated? NO. Partial venue set, per-provider, preserved separately.
L2 = aggregated price levels with genuine size and genuine order count.
     30 levels/side requested (60 entitled). Two venues (Nasdaq + ArcaBook).
L3 / MBO = NONE. No order IDs, no add/cancel/modify/fill events, no queue position.
```

**Dizer must not call its current feed "Level 3."** It is **MBP-style aggregated depth**. This matches the terminology in §15.

### 7.2 Why there are no order IDs — and it is not fixable by parsing `[OFFICIAL DOCUMENTATION]`

Futu's `get_order_book` documentation states the per-order detail dictionary (exchange order ID → volume) is available for **HK-SF quotes only**: *"Up to 1000 order details of ask with HK SF market quotes. Other quote rights does not support access to such details."*

**For US equities, Moomoo supplies aggregated levels plus an order count — and that is the ceiling of the entitlement.** `[OFFICIAL DOCUMENTATION]` `[NOT TESTED]` (not directly re-verified against a US order-details response, because the docs are explicit and the struct is absent from the Rust parser).

### 7.3 What genuine L3 would require

| Source | Genuine US order IDs? | Retail cost |
|---|---|---|
| **Databento historical MBO** | ✅ `order_id` uint64, `action` ∈ Add/Cancel/Modify/cleaR/Trade/Fill | **$125 free credit, from $0.40/GB** `[OFFICIAL DOCUMENTATION]` |
| Databento **live** MBO | ✅ but commercial-only licence | ❌ Plus $1,500/mo **annual** + TotalView-ITCH **$1,690/firm + $84/user, "Commercial only"** |
| **Nasdaq TotalView direct** | ✅ | **$15/month non-professional** `[OFFICIAL DOCUMENTATION]` |
| IBKR TotalView-OpenView | ✅ | $16.50/mo non-pro, 3–60 L2 symbols |
| Moomoo/Futu | ❌ US | — |

**Recommendation: do not chase L3 now.** The genuinely affordable L3 path (Databento historical MBO) cannot be displayed live; the live path (Nasdaq direct $15/mo) requires a vendor who will sell to retail. Dizer's practical depth need is better served by *using the 60 levels it already has* (§6.2).

---

# 8. Historical data findings

### 8.1 Moomoo 1m is genuinely clean `[LIVE PROVIDER]`

```
[HIST:1m] SPY total=5363 latest_day=2026-10-01 day_count=563
         first=2026-10-01 04:01:00 ET last=2026-10-01 13:23:00 ET PRE=329 RTH=234 ATH=0
[HIST:1m:HOURS] 04=59 05=60 06=60 07=60 08=60 09=60 10=60 11=60 12=60 13=24 14=0 ...
```
- **No hour is short** (59/60/60.../60/24-partial). **No fabricated gaps.**
- PRE and RTH both present and correctly split; ATH correctly 0 at 13:23 ET (session not started — this is correct, not a gap).
- 1-minute live bars stream correctly and are single-source (`[PUSH:KL:1m] ... source=Webull` etc.).
- Normalisation to **10m from genuine 1m** is correct, with honest header rules (`barAggregation.ts:10-25`) — *"if the source series has gaps, the output has gaps"* — and `vwap` deliberately undefined on aggregated bars.

### 8.2 Bar ordering is normalised — Webull's descending wire order is NOT a defect `[CODE INSPECTION]`

`[LIVE PROVIDER]` Webull M1 returns **newest-first** (`first='2026-10-01T17:28' last='...T09:09'`). Dizer sorts ascending at `MarketDataSubscriptionManager.ts:2978`, `:3545`, `:3680`, `:3837` and in `historicalBars.ts:76, 474, 611, 633`. Alpaca was explicitly verified `ascending_sort=true`. **No ordering defect. Ordering was not "fixed" — it was already correct.**

### 8.3 Webull M1 is stale for 6 of 7 symbols — defect D2 `[LIVE PROVIDER]`

Newest Webull M1 bar vs capture time (2026-10-01 13:28–13:29 ET):

| Symbol | Newest M1 bar | Staleness |
|---|---|---|
| SPY | 17:28 UTC | **current** |
| AAPL | 09:08 UTC | **8h 20m** |
| MSFT | 09:04 UTC | **8h 25m** |
| SOFI | 09:00 UTC | **8h 29m** |
| AMC | 2026-09-30 21:51 UTC | **~19.6 h** |
| PLUG | 2026-09-30 23:25 UTC | **~18 h** |
| SNDL | 2026-09-30 13:52 UTC | **~27.6 h** |

This is fully consistent with the previously-observed app behaviour where **AAPL and MSFT received `coverage 0/10` from Webull while SDEV succeeded**. It is a **Webull data-availability problem, not a routing fault** — and Dizer's ownership logic correctly refused to invent an owner, keeping canonical source `NONE`. That was the right call.

Aggravating factor `[CODE INSPECTION]`: because `WEBULL_ENV=sandbox`, `webull/client.rs:34,44-46` throttles bar requests to `SANDBOX_BARS_REQUEST_SPACING_MS = 2_050` (sandbox tier 30/60s vs production 60/60s). Sandbox throttling is being applied to what was believed to be a production provider.

### 8.4 Alpaca 1m coverage varies 6× by liquidity `[LIVE PROVIDER]`

Same 48 h window, `limit=1000`, all ascending:

| SPY | AAPL | MSFT | SOFI | PLUG | AMC | **SNDL** |
|---|---|---|---|---|---|---|
| 803 | 785 | 784 | 799 | 600 | 546 | **136** |

**SNDL returns 136 bars where SOFI returns 799** — a 5.9× gap purely from IEX liquidity. This is the concrete reason IEX cannot serve small caps. Bar *counts* differing here is explained and is **not** a defect; it is the expected consequence of a single-venue feed.

### 8.5 Alpaca DAILY volume is IEX-only — defect D7 `[LIVE PROVIDER]`

| Source | SPY day volume |
|---|---|
| Moomoo (two venues) | 25,072,533 |
| Webull | 25,738,872 |
| **Alpaca IEX** | **814,722** |

**Alpaca's SPY daily volume is ~3.2% of consolidated.** If Alpaca DAILY ever becomes canonical, **volume is wrong by ~30×**. The current use of Alpaca (DAILY + monitoring) must never silently promote its volume field into a consolidated claim.

### 8.6 10,000-bar retention and channel filtering `[CODE INSPECTION]`

`BAR_SERIES_CAP['1m']` with `HISTORICAL_1M_MAX_BARS` fallback; retention keeps the **newest** N (`historicalBars.ts:633`). `BarChannels` means a filtered bootstrap leaves unrequested channels **empty and honestly reported** ("skipped", not zero-filled) — `MoomooMarketDataProvider.ts:536`. This is correct and should be preserved: **an honest empty channel is strictly better than a fabricated zero.** It does mean DAILY is currently empty for Moomoo (`D=0`), which feeds defect D8.

### 8.7 Single-source, no merge, no inferior overwrite `[RUNNING APPLICATION]`

From the 83-minute painted run and this run: `sources=Webull` on every SDEV line, monotonic `1m=3096→3100`, `daily=0→400` exactly once, **0 chart clears**. In this run ownership moved `NONE → Webull` (no-incumbent) then `Webull → Moomoo/OpenD` (`incumbent-disconnected`) and never flapped. The anti-flap architecture **behaved correctly under a real fault**. ✅

---

# 9. VWAP findings

### 9.1 The implementation is honest about its anchor `[DETERMINISTIC TEST]` + `[CODE INSPECTION]`

`calculateVwap` (`src/indicators/calculations.ts:79`) and `calculateVwapHistory` (`:97`) reset per ET day and anchor at **04:00 ET**. Tests confirm: *"resets default VWAP at 04:00 ET and excludes every previous-session bar"*, and *"returns null rather than inventing VWAP without positive volume."* **No previous-day contamination, no invented VWAP.** 10m and DAILY VWAP are deliberately `enabled=false` in the live app — correct, since aggregated bars have no intra-bar tick distribution (`barAggregation.ts:15,104`).

### 9.2 Defect D6: the label says VWAP; the value is a typical-price approximation `[CODE INSPECTION]`

```ts
// calculations.ts:86
const price = Number.isFinite(bar.vwap) ? bar.vwap! : (bar.high + bar.low + bar.close) / 3;
```
And no provider ever supplies `bar.vwap`:
- `MoomooMarketDataProvider.ts:874` / `WebullMarketDataProvider.ts:508` / `AlpacaMarketDataProvider.ts:637` — all `vwap: bar.vwap ?? undefined`
- Rust models declare `vwap: Option<f64>` but initialise `vwap: None` at `models.rs:162, 204` and never populate it.

**Therefore the "VWAP" line Dizer draws is, for every real bar, `(H+L+C)/3` — a typical-price approximation, not a volume-weighted average price.**

### 9.3 Defect D9: the genuine VWAP input is already being received and thrown away `[CODE INSPECTION]`

Rust `KLine` **parses `turnover: f64`** (traded value) — and it is **never propagated** to the TypeScript layer. Grep for `turnover` across `models.rs`, `moomoo/types.ts` and `MoomooMarketDataProvider.ts` returns nothing.

With genuine per-bar `turnover` and `volume`, a **true** session VWAP is simply `Σ turnover / Σ volume` — exactly volume-weighted, exactly genuine, using data Dizer already receives and already parses. **This is the highest-value, lowest-risk data-quality improvement available, and it requires no new provider.**

*(Validation that `turnover/volume` lands in a plausible price band is still `[TEST FIRST]` — that check was not run.)*

---

# 10. PRE / RTH / ATH findings

| | Moomoo `[LIVE PROVIDER]` | Webull `[LIVE PROVIDER]` | Alpaca `[LIVE PROVIDER]` |
|---|---|---|---|
| PRE | ✅ 329 bars, 04:00–09:30 | ⚠️ stale (see §8.3) | ⚠️ IEX, thin |
| RTH | ✅ 234 bars | ⚠️ stale | ⚠️ IEX, thin |
| ATH | **0 bars at 13:23 ET — correct, session had not opened** | ⚠️ | ⚠️ |

**Verdict:** Moomoo PRE/RTH is verified good.

### 10.1 ATH — VERIFIED LIVE `[LIVE PROVIDER]`

The ATH window (16:00–20:00 ET) was captured live at 18:59–19:06 ET on 2026-10-01, closing the previously-pending test.

**OpenD reports the correct session:**
```
[GS] market_us=10 session=AFTER_HOURS server_time_ms=2026-10-01 22:59:34
     qot_logined=true trd_logined=true qot_svr_ip=Some("49.51.78.184")
```

**Snapshots during ATH are real, with a full trading day of volume:**
```
[SNAP] SPY  cur=763.99 bid=764.66(x55)  ask=764.69(x126) high=765.65 low=758.7901
            last_close=762.63 vol=47,686,762 ts=2026-10-01 22:59:34
[SNAP] AAPL cur=330.32 bid=330.43(x5)   ask=330.63(x1)   high=332.4816 low=325.81
            last_close=333.02 vol=36,259,765 ts=2026-10-01 22:59:43
[SNAP] SOFI cur=15.84  bid=15.81(x125)  ask=15.83(x3)   high=16.03 low=15.53
            last_close=15.72 vol=37,285,131 ts=2026-10-01 23:06:01
[SNAP] PLUG cur=1.89   bid=1.89(x3503)  ask=1.90(x5252) high=1.93 low=1.86
            last_close=1.94 vol=45,342,893 ts=2026-10-01 23:05:04
```
SPY's cumulative volume grew **25,072,533 (13:23 ET) → 47,686,762 (18:59 ET)** — the full-day figure, with price moved 763.36 → 763.99. **Genuine ATH data, correctly attributed to the after-hours session.** A TH quote is present and two-sided.

`[PUSH:L1] SOFI ... provider=2026-10-01 20:00:00 update_time=2026-10-01 16:00:00` — after-hours L1 pushes carry a **16:00:00 ET print timestamp** (the RTH close reference) while arriving at 23:06 local. The provider timestamp is a session reference, not a quote time; consumers must not treat it as freshness.

### 10.2 Defect D18 — Moomoo subscription rejects with an OVERNIGHT-session error during ATH `[LIVE PROVIDER]`

Subscriptions during the ATH capture failed intermittently and **succeeded for some symbols while failing for others**, in the same session:

```
[SNAP] SOFI ret_type=0    (ok)
[SUB:L1] SOFI ret_type=0  [SUB:T&S] SOFI ret_type=0  [SUB:L2] SOFI ret_type=0  [SUB:KL] SOFI ret_type=0
[SNAP] PLUG ret_type=0    (ok)
[SUB:L1] PLUG ret_type=-1 msg="Failed to retrieve US stock overnight session status."
[SUB:L1] SPY  ret_type=-1 msg="Failed to retrieve US stock overnight session status."
[SUB:L2] SPY  ret_type=-1 msg="Failed to retrieve US stock overnight session status."
[SUB:KL] SPY  ret_type=-1 msg="Failed to retrieve US stock overnight session status."
```

And at 23:03 the gateway returned `Network interruption.` on **snapshot, history, and every subscription type**, then recovered by 23:06. Also observed: `[FAIL] HISTORY:1m(SPY): ret=-100 msg="NN_ProtoRet_TimeOut"` and `ret=-1 msg="NN_ProtoRet_ByDisConnOrCacnel"`.

**The gateway endpoint itself moved between captures** — `49.51.78.184` → `43.153.233.241` → `49.51.78.96`. Moomoo load-balances the quote server, and one endpoint raised `Network interruption.` while others served normally.

**Impact, traced end-to-end `[CODE INSPECTION]`:** a rejected subscription raises a hard error through `request_sub` (`client.rs:1231-1233` → `Err(join_error(...))`) → `apply_sub_kind` returns `Err(e)` and **rolls back the `subscribed` map to `old`** → `subscribe_depth` propagates the error → the Tauri command returns `Err` → `openDepth` catches it at `MoomooMarketDataProvider.ts:446-454` and sets `depthSubErrors.set(sym, msg)` + `setStatus({ errorMessage: msg })`.

Consequence chain for the **current-day bar channel specifically**:
1. `moomoo_subscribe_bars` fails → `status.errorMessage` is set.
2. `shouldYieldHistoricalOwnership` returns `{ yield: true, reason: 'incumbent-reports-error' }` at `MarketDataSubscriptionManager.ts:1316`.
3. So a **transient Moomoo gateway hiccup can cause Moomoo to voluntarily surrender canonical historical ownership.**
4. Worse — even if ownership is retained, the **current-day 1m bar channel is not subscribed**, so live bars stop forming for that symbol.

This means **every ATH/OVERNIGHT session carried a real risk of losing live bars and/or canonical ownership**, from a cause that has nothing to do with data quality. It is the same failure class as the previously-documented "transient `connected=false`" open item: **a transport wobble is being interpreted as a provider fault.**

**RESOLVED — see §10.2.1 below.**

**Alpaca bar timestamps are stamped at session open (`t=2026-10-01 04:00:00Z`), not midnight** — consistent across all three providers, so ET day bucketing is correct and must not be "fixed."

### 10.2.1 D18 RESOLUTION — session rejection is not a provider failure ✅

**ROOT CAUSE:**

Provider health was inferred from the mere **presence of `status.errorMessage`**. That conflated two
conditions with opposite correct responses, so a polite session decline was indistinguishable from a
broken provider. The exact measured trigger:

```
[SUB:L1] SPY ret_type=-1 ret_msg="Failed to retrieve US stock overnight session status." err_code=0
[SUB:KL] SPY ret_type=-1 ret_msg="Failed to retrieve US stock overnight session status." err_code=0
[SUB:L2] SPY ret_type=-1 ret_msg="Failed to retrieve US stock overnight session status." err_code=0
[SUB:L1] SPY ret_type=0   <-- note: L1 succeeded in the SAME run for other symbols
```

Two structural facts made it a correctness bug rather than a display bug:

1. **The error carried no classification across the boundary.** `RawResponse.ret_type`/`ret_msg` are
   rich at the Rust layer, but `request_sub` reduces them to `Err(join_error(&response))` — a bare
   `String`. Every later boundary (Tauri `Err`, `errorMessage(err)`, `setStatus({errorMessage})`) had
   only text to work with, so the distinction the provider DID have was discarded at the first hop.
2. **Three consumers all read "errorMessage is present" as "provider is broken"**:
   `CapabilityRouting.ts:104` (`score -= 500`), `shouldYieldHistoricalOwnership`
   (`incumbent-reports-error` → surrender canonical ownership), and the Data Sources capability state
   (`ERROR`).

There was a second, subtler contributor: `applyStreamSnapshot` **overwrote `errorMessage` wholesale on
every re-published snapshot**, so even a correct transient classification had no place to live and no
stable way to clear.

**OLD BEHAVIOR:**

```
OpenD QOT_SUB ret_type=-1 "…overnight session status."
  -> request_sub -> Err("Failed to retrieve US stock overnight session status.")
  -> Tauri Err -> errorMessage(err)
  -> setStatus({ errorMessage: msg })
  -> CapabilityRouting: score -= 500                    (provider demoted)
  -> shouldYieldHistoricalOwnership: incumbent-reports-error
  -> canonical Moomoo ownership SURRENDERED
  -> current-day 1m bar channel silently stops
```

An overnight **LADDER** subscription being declined therefore stopped the **1m REST/bar** pipeline —
capabilities that have nothing to do with each other.

**NEW BEHAVIOR:**

A typed classification (`src/market-data/providerHealth.ts`) makes the distinction explicit, and every
health consumer branches on the **classification**, not on the presence of a string:

| State | Meaning | Demotes? | Yields ownership? |
|---|---|---|---|
| `HEALTHY` | operational | no | no |
| **`NOT_ELIGIBLE_THIS_SESSION`** | **provider up; capability unavailable in the current session** | **NO** | **NO** |
| `CAPABILITY_ERROR` | one capability genuinely failed | yes (that capability) | yes |
| `TRANSPORT_ERROR` | socket/upstream transport failure | yes | yes |
| `PROVIDER_ERROR` | provider broadly unhealthy | yes | yes |
| `STALE` | valid data stopped updating | yes | yes |

- Classification happens **once, at the point of failure**, where the raw message still exists
  (`recordCapabilityFailure`), and is carried structurally thereafter.
- `errorMessage` is deliberately **left unset** for a session decline, so the routing penalty and the
  ownership gate cannot fire; `connected`/`dataQuality` are left untouched.
- The decline is still **honestly surfaced** — as `healthState`, as a distinct Data Sources capability
  state `NOT ELIGIBLE THIS SESSION` (never `ERROR`), and in the runtime log
  (`boundary-live.moomoo_session_ineligible`).
- **Classification is scoped to a capability.** An L2 decline cannot touch `historicalBars`.
- **`clearCapabilityFailure` makes recovery symmetric**, so failure handling is not sticky.
- Genuine faults behave **exactly as before**: failover is unchanged, proven by tests D/E/F and by a
  contrast test asserting a connected `TRANSPORT_ERROR` still yields as `incumbent-transport-error`.

Classification is deliberately **not** string-special-casing one message: the session family is
matched (`overnight session status`, `session status is not available`, `not available during this
session`), while **entitlement/permission text is explicitly NOT treated as session noise** — a
permanent loss of entitlement must keep failing over.

**RUNTIME PROOF:**

**`PENDING LIVE SESSION`** — the runtime A/B reproduction could not be performed in this window, and it
is not faked:

- `OpenD 127.0.0.1:11111` is **down** (`port11111 = 0`) and was **not** restarted, per instruction.
- The rejection is an **OpenD/upstream session response**, so it cannot be reproduced without a live
  gateway.
- It is now **06:17 ET**, outside the ATH/overnight window (~20:00–04:00 ET) in which OpenD queries
  overnight session status — the same window that produced the rejection at 23:03 ET.

The live evidence for the defect itself was captured during the ATH run and is archived in
`ath_raw.out.log` / `ath_raw2.out.log` (quoted verbatim in ROOT CAUSE above). The before/after runtime
comparison must be captured in the next ATH window.

**MUTATION PROOF:**

3/3 mutations caught — forcing the classification to conflate a session decline with a fault makes the
suite fail, which is precisely the regression D18 is:

| Mutation | Effect | Result |
|---|---|---|
| `session-decline-becomes-provider-error` | `classify()` marks `NOT_ELIGIBLE_THIS_SESSION` as `isFault: true` | **CAUGHT** (2 tests failed) |
| `session-decline-classified-as-provider-error` | session patterns disabled → falls through to `PROVIDER_ERROR` | **CAUGHT** (2 tests failed) |
| `providerHealthFault-ignores-session-state` | `providerHealthFault` reclassifies the session state as a fault | **CAUGHT** (4 tests failed) |

Restored tree re-verified: **15 passed, 0 failed.**

Tests A–J (all `[DETERMINISTIC TEST]`), driving the **real** manager and router:

| # | Scenario | Result |
|---|---|---|
| A | session rejection → no ownership surrender, no reseed, chart intact | ✅ (challenger forced via `adoptOwner`, so the GATE is genuinely reached) |
| B | rejection while Moomoo owns healthy history → owner remains Moomoo (12 rechecks) | ✅ |
| C | L2 session rejection → historical bars unaffected, depth shows `NOT ELIGIBLE THIS SESSION` | ✅ |
| D | genuine incumbent failure → failover still works | ✅ |
| E | socket disconnect → failover still works | ✅ |
| F | login lost → failover, then recovery is not sticky | ✅ |
| G | stale canonical series → revalidation still occurs | ✅ |
| H | manual pin + session rejection → pin remains authoritative | ✅ |
| I | eligibility changes with the session → capability recovers | ✅ |
| J | late rejection after a symbol switch → cannot poison the current symbol | ✅ |

Plus the classification contract and a decisive **contrast** test: an identical CONNECTED state carrying
a `TRANSPORT_ERROR` **does** yield ownership, as `incumbent-transport-error`.

`npx vitest run src/market-data`: **22 passed / 1 skipped files, 264 passed / 3 skipped tests** (up from
249 — the 15 new tests). `npx tsc --noEmit` clean. `cargo build --lib` clean.

**REMAINING RISK:**

1. **Runtime before/after is unverified** — `PENDING LIVE SESSION`. The fix is proven by deterministic
   tests and mutation, not yet by a captured live ATH rejection. **Do not mark D18
   `LIVE PROVIDER VERIFIED` until that capture exists.**
2. **Pre-existing gap found in passing (NOT D18, NOT FIXED):** `timeframeCapability('1m')` maps to
   `streamingBars`, but the ownership gate at `MarketDataSubscriptionManager.ts:1391` reads
   `providerCapabilityErrors…historicalBars`. A **failed 1m probe is therefore invisible to the
   ownership gate** and cannot yield ownership via `incumbent-request-error`. Verified present at
   `HEAD` (pre-existing, not introduced here). Out of scope for D18; recorded for triage.
3. **The `-500` routing penalty does not reliably change the winner.** In the contrast test the gate
   correctly ACCEPTed `Moomoo → Webull` on a transport fault, yet the router re-resolved back to Moomoo
   on the next pass, so the post-reseed owner snapped back. The gate is right; router ranking is the
   weaker link. This is the same class as the previously-fixed double-authority issue and deserves its
   own look.
4. **The R4s self-healing retry no longer re-attempts a session decline on a 4 s timer** — it is left to
   the session-driven re-assert, since eligibility changes with the session and not with a timer. This
   is intended, but it means a session decline will not self-clear until the session actually changes.
5. **`healthScope` is a single value**, so a provider with simultaneous declines on two capabilities
   records only the latest. Harmless today (the classification is provider-scoped and non-faulting) but
   it is a schema limitation worth widening if per-capability session states ever need to coexist.

### 10.2.2 D20 RESOLUTION — 1m failure capability attribution ✅

**ROOT CAUSE:**

`timeframeCapability(timeframe)` returned `streamingBars` for every timeframe except `'D'`, and it was
applied to `fetchHistoricalBars` — the **single funnel for every HISTORICAL REQUEST** the manager
issues (fast 1m seed, deep 1m enrichment, the manual-pin cascade, and DAILY day context). A genuine
failed 1m historical request was therefore recorded under a capability the historical-ownership gate
never reads (`shouldYieldHistoricalOwnership` reads `providerCapabilityErrors[…].historicalBars`), so
**a broken incumbent could keep canonical historical ownership after its actual 1m request had
failed** — the exact inversion the gate exists to prevent.

The taxonomy was conflated: a REQUEST failure and a LIVE-STREAM failure are different operations, and
the old mapping gave both the same capability.

Mapped operations `[CODE INSPECTION]`:

| # | Operation | Correct capability |
|---|---|---|
| 1 | historical 1m request (`fetchHistoricalBars`) | **historicalBars** |
| 2 | historical FAST seed (`probeHistorical` stage=fast) | **historicalBars** |
| 3 | historical DEEP enrichment (`probeHistorical` stage=deep) | **historicalBars** |
| 4 | live/forming 1m bar (`handleBar`) | **streamingBars** (correct, unchanged) |
| 5 | provider-native streaming bar push | **streamingBars** (correct, unchanged) |
| 6 | locally constructed/forming bar (`applyTradeToFormingMinute`) | **streamingBars** (correct, unchanged) |
| 7 | reconnect/recovery request | transport/provider health (unchanged) |

Only operations 1–3 were misclassified. Operations 4–6 were already correct and were deliberately left
alone — the live path keeps its own attribution, so a live-stream failure still cannot masquerade as a
historical one.

**OLD:**

```
fetchHistoricalBars('1m') fails
  -> recordProviderError(..., timeframeCapability('1m') = 'streamingBars', msg)
  -> shouldYieldHistoricalOwnership reads ...historicalBars  ->  undefined
  -> reason 'incumbent-request-error' NEVER fires
  -> broken incumbent retains canonical historical ownership
```

**NEW:**

```
fetchHistoricalBars(<any timeframe>) fails
  -> recordProviderError(..., requestCapabilityForTimeframe(tf) = 'historicalBars', msg)
  -> shouldYieldHistoricalOwnership reads ...historicalBars  ->  msg
  -> reason 'incumbent-request-error' -> legitimate yield
```

The function was **renamed** (`requestCapabilityForTimeframe`) so its contract is unambiguous: it
describes what a *request* failure belongs to, not what a timeframe "is". Success clearing follows the
same taxonomy, so recovery is symmetric.

An additional reader was found and deliberately **left unchanged**: the deep-phase fallback filter reads
`streamingBars`. Changing it was attempted and then **reverted**, because it is not independently
observable (the fast request clears the error before deep normally runs) and the brief required the
**smallest correct fix** with test coverage rather than an unverifiable extra edit. Recorded here so it
is not mistaken for an oversight.

**TEST PROOF:**

`src/market-data/__tests__/CapabilityAttribution1m.test.ts` — 11 tests, driving the **real** manager and
router `[DETERMINISTIC TEST]`:

| # | Scenario | Result |
|---|---|---|
| A | FAST historical 1m request fails → `historicalBars` error visible; gate yields `incumbent-request-error` | ✅ |
| B | DEEP historical 1m fails while canonical series is adequate → bars are never blanked | ✅ |
| C | live streamingBars failure only → historical ownership does NOT yield | ✅ |
| D | historicalBars succeeds while streamingBars fails → ownership remains valid | ✅ |
| E | historicalBars fails while streamingBars healthy → gate sees it, stream untouched | ✅ |
| E2 | writer and gate reader use the SAME capability string | ✅ |
| F | `NOT_ELIGIBLE_THIS_SESSION` → no false historical failure (D18 preserved) | ✅ |
| G | manual pin → remains authoritative through an unpinned 1m failure | ✅ |
| H | late failure from an old symbol → cannot poison the current symbol | ✅ |
| I | provider disconnect → existing failover works | ✅ |
| J | recovery → the historical capability error clears correctly | ✅ |

One pre-existing test was corrected rather than worked around:
`SelfHealing.test.ts` "resolves a never-returning historical request…" asserted the failure under
`streamingBars` — it encoded the misclassification. It now asserts `historicalBars`, which is what a
`getHistoricalBars('AAPL','1m')` call actually is.

**MUTATION:**

2/2 caught `[DETERMINISTIC TEST]`:

| Mutation | Effect | Result |
|---|---|---|
| `restore-1m-to-streamingBars-misclassification` | `requestCapabilityForTimeframe` returns `streamingBars` for 1m | **CAUGHT** (3 tests failed) |
| `ownership-gate-reads-streamingBars-instead` | the gate reads `streamingBars`, hiding a historical failure | **CAUGHT** (3 tests failed) |

Restored tree re-verified: **11 passed, 0 failed.**

**D18 REGRESSION:**

Unchanged and re-verified: `SessionIneligibilityD18.test.ts` **15/15 passing**. The session-classification
path is untouched by this change (`requestCapabilityForTimeframe` governs request ERROR records; D18
governs provider health classification). Full suite: **275 passed / 3 skipped** (up from 264 — the 11
new tests), `tsc --noEmit` clean.

**ROUTER RE-RESOLUTION OBSERVATION → RESOLVED AS D21 (§10.2.3).**

The observation above was preserved verbatim as the evidence base for D21, which has since been
traced and fixed. See §10.2.3.

### 10.2.3 D21 RESOLUTION — the router re-selected a transport-faulted provider ✅

**ROOT CAUSE (two independent causes, both required for the symptom):**

**Cause 1 — `AutoDataRouter.isServiceable` never consulted provider health.**
For `historicalBars` it checked only `requestError`, `historicalEmptyMs` and live staleness. A
provider carrying a hard `TRANSPORT_ERROR` was therefore judged **serviceable**, so the hysteresis
branch at `AutoDataRouter.ts:141` ("a healthy owner STAYS the owner") kept it as owner indefinitely.

That produced a **circular routing trap**, because the incumbent's score bonuses are derived from
`lastDataAtBySymbol`, which is only non-null **while the provider is the owner**:

```
Moomoo: 1000 base + 400 (symbolDataAgeMs !== null) + 500 (providerDataAgeMs fresh) − 500 (TRANSPORT_ERROR fault)
      = 1400
Webull: 1000 base only (never delivered for this symbol -> both ages null)
      = 1000
```

The `-500` fault penalty **was** applied — it was simply swamped by **+900 of incumbent-only
bonuses** the challenger could not earn, because earning them required first being selected, and
selection required having delivered. The challenger could never break in.

**Cause 2 — the seed re-adopted the measured winner into the canonical slot.**
Even once the router resolved correctly, `doSeedSymbol` called `adoptOwner` +
`caps.set('historicalBars', supplier)` with the measured fast winner (Moomoo, which still had
usable history), silently reversing the ownership gate's decision.

**SCORE BREAKDOWN BEFORE:**

| Component | Moomoo/OpenD | Webull |
|---|---|---|
| base (connected + declares capability) | 1000 | 1000 |
| feed eligibility | pass | pass |
| manual pin | none | none |
| `symbolDataAgeMs` (+400 if non-null) | **+400** | 0 (null) |
| freshness (+500 if `providerDataAgeMs <= staleness`) | **+500** | 0 (null) |
| health fault penalty (−500) | **−500** | 0 |
| request error (−600) | 0 | 0 |
| empty backfill (−800) | 0 | 0 |
| coverage bonus | 0 | 0 |
| slow fetch (−250) | 0 | 0 |
| **TOTAL** | **1400** | **1000** |

**AUTHORITY PATH:**

There is **one** ownership slot (`AutoDataRouter.current`), written by `adoptOwner`, and it is shared
by the router and the seed — so this was **not** a new dual-authority bug. The defect was that the
slot's *decider* (`isServiceable`) could not see current health, and the seed's adoption sync could
overwrite the slot using capability evidence the gate had already rejected for health reasons.
Canonical ownership and the router recommendation were never competing; they were both being fed a
health-blind verdict.

**FIX (smallest semantic change, two parts):**

1. **`healthFault` is now part of `AutoRoutingEvidence` and is checked FIRST in `isServiceable`** —
   before request errors, empty backfills and staleness. Current provider health therefore outranks
   past delivery evidence. It is **capability-scoped** (`providerHealthFaultFor`) so a
   `streamingBars`-only fault does not make a provider unserviceable for `historicalBars`, and
   `NOT_ELIGIBLE_THIS_SESSION` stays a non-fault (D18).
2. **The seed's adoption sync is suppressed for an unserviceable measured winner**
   (`providerUnserviceableFor`), so AUTO can no longer reverse its own fault failover. **A manual pin
   is never suppressed** — the pin is absolute and keeps the slot while failing, surfacing its error
   honestly.

No time-based cooldown was introduced. Recovery is **evidence-driven**: the moment the fault clears,
`healthFault` is false, the provider is serviceable, and it is a normal candidate again. It does not
automatically reclaim ownership — the ordinary ownership gate decides.

**FAILOVER PROOF:**

`[DETERMINISTIC TEST]` `RouterCurrentFaultD21.test.ts` — 18 tests driving the real manager and router:

| # | Scenario | Result |
|---|---|---|
| A | healthy incumbent + delivery history vs healthy challenger → no flip | ✅ |
| B | `TRANSPORT_ERROR` incumbent → challenger wins AND remains owner across further passes | ✅ |
| C | `PROVIDER_ERROR` incumbent → challenger can win | ✅ |
| D | disconnected incumbent → challenger can win | ✅ |
| E | `NOT_ELIGIBLE_THIS_SESSION` → no failover (D18 preserved) | ✅ |
| F | `streamingBars`-only fault → historical ownership unaffected | ✅ |
| G | genuine `historicalBars` failure → gate can yield | ✅ |
| H | challenger adopted after fault → next rechecks never restore the faulted incumbent | ✅ |
| I | recovered provider becomes **eligible** again (not permanently blacklisted) | ✅ |
| J | recovered provider does not **steal** from a challenger with superior coverage | ✅ |
| K | manual pin stays authoritative while the pinned provider faults | ✅ |
| L | old-symbol fault cannot poison the current symbol | ✅ |
| M | stale incumbent → existing revalidation preserved | ✅ |
| N | both providers unhealthy → no fabricated healthy route (both show ERROR honestly) | ✅ |
| — | **starvation/bootstrap:** a never-delivered challenger becomes canonical and earns delivery | ✅ |
| — | fault alone inverts the desirability ratio (same proposal, healthy vs faulted) | ✅ |
| — | full lifecycle: fault → challenger delivers → incumbent recovers without a blind flip | ✅ |
| — | permanently faulted provider never reclaims ownership across 15 passes | ✅ |

**NO-FLAP PROOF:**

Test A: 8 consecutive rechecks with the healthy challenger explicitly proposed produce **zero**
accepted switches. Test H: 10 further passes after failover produce zero `Webull -> Moomoo` accepts.
The `+400`/`+500` delivery bonuses remain intact and still favour a healthy incumbent — they were
**not deleted**, only prevented from outvoting a current hard fault. This is what keeps A passing.

**RECOVERY PROOF:**

Test I proves a recovered provider returns to the candidate set. Test J proves recovery is
**eligibility, not restoration**: Moomoo recovers while Webull is the healthy canonical owner, and
Webull keeps ownership. Test "full lifecycle" proves the whole sequence without a blind flip.
Recovery is state/evidence-driven — there is no cooldown timer anywhere in this fix.

**MUTATIONS:**

3/3 caught `[DETERMINISTIC TEST]`:

| Mutation | Effect | Result |
|---|---|---|
| M1 `has-delivered-bonus-outweighs-transport-fault` | `isServiceable` ignores current health again | **CAUGHT** (8 failed) |
| M2 `recheck-overwrites-adopted-owner` | seed re-adopts an unserviceable winner into the slot | **CAUGHT** (10 failed) |
| M3 `transport-fault-permanently-excludes-after-recovery` | latching unserviceable forever | **CAUGHT** (8 failed) |

Restored tree re-verified: **18 passed, 0 failed.**

**REGRESSION:**

Full `src/market-data` suite: **293 passed / 3 skipped** (up from 275 — the 18 new tests), 0 failures.
`npx tsc --noEmit` clean. D18 (`SessionIneligibilityD18`, 15/15) and D20
(`CapabilityAttribution1m`, 11/11) both pass unchanged.

**RUNTIME STATUS:**

**Deterministic only.** OpenD was not restarted (not required, and `port11111 = 0`). Every claim here
is `[DETERMINISTIC TEST]` on the real manager/router, or `[CODE INSPECTION]`. No live provider
capture was taken for D21, so it must **not** be labelled `LIVE PROVIDER VERIFIED`.

**Evidence is preserved** in the deterministic reproduction above; the fix is complete.

### 10.2.4 D22 RESOLUTION — Moomoo T&S execution integrity ✅

**ROOT CAUSE:**

`ticker_prints` (`client.rs`) filtered a `QOT_UPDATE_TICKER` batch on **`price > 0.0` only**, so
EVERY OpenD Ticker push became a `MoomooTrade` and reached Time & Sales. `ticker_type` was merely
*decorated* onto `MoomooTrade.condition` as a human-readable label — its semantic value was
discarded instead of being used as an admission gate. Measured live, **81.8% of classified SPY
ticker pushes were excluded from the tape**: 2.4% proven non-executions and 79.4% of unproven type
(`UNKNOWN`), so the tape carried a large volume of events that were not verifiably executions.

**PROTOCOL SEMANTICS (source of truth):**

Moomoo/Futu's official `TickerType` enumeration — `py-futu-api`'s `constant.py`, which maps each
name to its `Qot_Common_pb2.TickerType_*` proto constant, **32 values**, corroborated by the
official definitions doc and the `Real-time Ticker` reference:

| Meaning (official) | Values | Classification |
|---|---|---|
| Regular sale, Pre-market trade, Odd lot trade, Bunched trade, Cash trade, Cross-market, Overseas trade, same-broker regular sale, electronic/contingent/after-hours contract | `AUTO_MATCH`, `LATE`, `INTER_AUTO_MATCH`, `ODD_LOT`, `BULK`, `CRASH`, `CROSS_MARKET`, `BULK_SOLD`, `FREE_ON_BOARD`, `RULE127_OR_155`, `SELLER`, `T`, `EXTENDED_TRADING_HOURS`, `CONTINGENT`, `OTC_SOLD`, `ODD_LOT_CROSS_MARKET`, `OVERSEAS` | **EXECUTION** |
| Non-regular sale (matched-trade absent), auction, derived/reference prices | `NONE_AUTOMATCH`, `INTER_NONE_AUTOMATCH`, `AUCTION`, `AVG_PRICE`, `MARKET_CENTER_OPEN_PRICE`, `MARKET_CENTER_CLOSE_PRICE`, `MARKET_CENTER_OPENING`, `PRIOR_REFERENCE_PRICE`, `NEXT_DAY`, `DELAY`, `DERIVATIVELY_PRICED`, `REOPENING_PRICED`, `CLOSING_PRICED`, `COMPREHENSIVE_DELAY_PRICE` | **NON_EXECUTION** |
| `UNKNOWN` (0) and anything outside the enum | — | **UNKNOWN** (never a print) |

Two corrections were made *during* this work, both from official sources rather than assumption:

1. The first draft rejected `ODD_LOT`/`INTER_*` as non-executions. The official Python callback
   example shows real `US.AAPL` ticks of type `ODD_LOT` carrying genuine volume — they are
   **real sales**. Rejecting them would have silently dropped real prints.
2. Numeric values were **verified** against Futu's `constant.py`, not inferred from doc ordering.
   The pre-existing constants independently matched, which corroborated the numbering.

`UNKNOWN` is deliberately NOT `EXECUTION`, and `0` is NOT silently treated as `AUTOMATCH`: the
provider documents `0` as literally "Unknown". Failing safe loses a print that is still counted and
surfaced; failing open fabricates a tape entry and corrupts the forming candle.

**OLD PIPELINE:**

```
OpenD QOT_UPDATE_TICKER
  -> parse_ticker (ticker_type parsed, then unused)
  -> ticker_prints: .filter(|t| t.price > 0.0)          <-- ONLY filter
  -> MoomooTrade { condition: ticker_type_name(..) }     <-- label, not a gate
  -> emit "moomoo:trade"
  -> MoomooMarketDataProvider.onMoomooTrade
  -> handleTrade -> tape buffer + applyTradeToFormingMinute (OHLC + VOLUME)
```

**NEW PIPELINE:**

```
OpenD QOT_UPDATE_TICKER
  -> parse_ticker
  -> classify_ticker_type(t.ticker_type) -> EXECUTION | NON_EXECUTION | UNKNOWN
  -> ticker_prints: .filter(price > 0.0).filter(classify(..).is_execution())   <-- GATE
  -> MoomooTrade { ticker_type: Some(raw), kind: Some("EXECUTION") }           <-- provenance
  -> emit "moomoo:trade"  (only executions ever emitted)
  -> MoomooMarketDataProvider.onMoomooTrade: re-checks kind === 'EXECUTION'    <-- 2nd boundary
  -> handleTrade -> tape buffer + forming candle
```
Rejections are counted per symbol (`non_execution` / `unknown`), logged on the 1st and every 500th
— observable without flooding. The raw protocol value survives as `MoomooTrade.tickerType`, and the
classified kind as `MoomooTrade.kind`, so no downstream consumer interprets Moomoo enums.

**RAW COUNT / CANONICAL EXECUTION COUNT / FILTERED** (archived live SPY RTH capture, 1,289
classified ticker pushes):

| ticker_type | Count | Classification | Tape |
|---|---|---|---|
| `UNKNOWN` (0) | 1,024 | UNKNOWN | rejected |
| `AUTOMATCH` (1) | 234 | EXECUTION | **admitted** |
| `AVG_PRICE` (24) | 31 | NON_EXECUTION | rejected |
| **total** | **1,289** | | **canonicalTapeCount = 234** |

`canonicalTapeCount == count(EXECUTION)` — the required invariant holds. Filtered = 1,055 (81.8%).

**WORDING, STATED PRECISELY.** The 1,055 filtered events are **NOT** all "non-executions." They
split into two different things:

- **31 (2.4%)** are **proven NON_EXECUTION** — `AVG_PRICE`, which the provider maps to a
  derived/observation value, not a matched sale.
- **1,024 (79.4%)** are **UNKNOWN** — `ticker_type == 0`, which Moomoo documents as literally
  "Unknown". They are correctly excluded from canonical T&S under **fail-safe** semantics, but it
  is **not proven** that they were non-executions. Calling them such would overclaim.

The composition also differs from the brief's assumption for that reason.

**VWAP/CANDLE/VOLUME IMPACT:**

Traced with `[CODE INSPECTION]` and `[DETERMINISTIC TEST]`:

| Path | Status | Evidence |
|---|---|---|
| T&S tape buffer (`tradesBySymbol`) | **AFFECTED** (now fixed at source) | non-executions reached it via `handleTrade` |
| Forming 1m candle **volume** | **AFFECTED** (now fixed at source) | `applyTradeToFormingMinute` adds `trade.size`; proven by test |
| Forming 1m candle **OHLC** | **AFFECTED** (now fixed at source) | same function sets open/high/low/close |
| L1 last price / last size | **AFFECTED** (now fixed at source) | `onMoomooTrade` set `state.lastTrade*`; test J proves a non-execution no longer moves it |
| Trade-rate / tape statistics | **AFFECTED** (now fixed at source) | derived from the same buffer |
| **Displayed day volume** | **NOT AFFECTED** | sourced from the provider SNAPSHOT / KL bars, not the ticker path |
| **VWAP** | **NOT AFFECTED** | `calculateVwap` uses (H+L+C)/3 over bars; bars come from `QOT_UPDATE_KL`, a different push |
| **Historical provider bars** | **NOT AFFECTED** | `to_bars` reads `KLine`, untouched — provider bars remain provider bars |

No historical bar was rewritten. The fix is at admission, so every downstream consumer is clean by
construction.

**TEST PROOF:**

- **Rust `[DETERMINISTIC TEST]`** — 11 checks in `moomoo::client::ticker_conformance`, executed for
  real by `src/bin/ticker_conformance.rs` (the `cargo test` harness cannot run on this machine:
  `STATUS_ENTRYPOINT_NOT_FOUND`). Covers A (AUTOMATCH admitted), B (NONE_AUTOMATCH rejected),
  C (UNKNOWN rejected, incl. 0), D (100 + 150 → exactly 100), E (plausible price/size still
  rejected), F (unusual price retained), G (raw value preserved), plus **all 32 enum values
  explicitly classified**, admission-count/print-filter agreement, zero-price dropping, and
  **real non-AUTOMATCH sales admitted**. One implementation, two runners.
- **TypeScript `[DETERMINISTIC TEST]`** — `MoomooMarketDataProvider.test.ts` +9 execution-gate
  tests (A–J incl. missing-`kind` fail-safe, no L1 movement from a non-execution), and
  `MoomooExecutionIntegrity.test.ts` (3 tests) proving the downstream impact: forming volume is the
  sum of ADMITTED print sizes only, symbol isolation, tape holds exactly what was admitted.
- Existing T&S normalization tests were updated to carry an explicit `kind` — they encoded the old
  permissive contract.

**MUTATION PROOF:** 3/3 caught `[DETERMINISTIC TEST]`:

| Mutation | Effect | Result |
|---|---|---|
| M1 `NONE_AUTOMATCH-treated-as-execution` | the measured offender returns to the tape | **CAUGHT** (4 checks) |
| M2 `UNKNOWN-treated-as-execution` | unclassified events admitted (fails open) | **CAUGHT** (3 checks) |
| M3 `ticker_type-dropped-before-normalization` | the gate removed from `ticker_prints` | **CAUGHT** (5 checks) |

Restored tree: **11 checks passed, 0 failed.**

**LIVE PROOF:** **`PENDING LIVE SESSION`.** OpenD is down (`port11111 = 0`) and was **not**
restarted. The raw counts above are re-derived from the **archived** ATH/RTH capture
(`SPY_RTH_capture.log`, `[LIVE PROVIDER]`), not from a fresh live session. A bounded live
re-capture reporting `rawTickerCount` / per-type counts / `canonicalTapeCount` / `filteredCount` is
required before this can be labelled `LIVE PROVIDER VERIFIED`.

**REMAINING RISK:**

1. **Live re-verification pending** — the counts are from an archive, not a fresh session.
2. **`ticker_type == 0` is 79% of the sample and is classified UNKNOWN.** Rejecting it is correct
   fail-safe behaviour, but if a future protocol version uses `0` for a real trade type, those
   prints would be dropped. The per-symbol `unknown` counter is the tripwire; it must be watched.
3. **Numeric enum values were sourced from the official SDK constants**, but a proto renumbering
   upstream would silently shift meanings. The 32-value completeness check plus the UNKNOWN counter
   are the mitigations.
4. **`cargo test` cannot execute on this machine.** All Rust verification runs through the
   standalone conformance binary; `#[cfg(test)]` wrappers exist but are unrun here.
5. **`moomoo` was made `pub` in `lib.rs`** (visibility only) so the conformance binary can execute
   the real code. Mirrors `webull`, which is public for the same reason, but it does widen the
   crate's public surface.
6. **One other agent's in-progress UI file (`CandleChart.tsx`) had 22 `tsc` errors** while this
   work was in progress — unrelated to this task (it was modified by another agent after this work,
   and was clean by the end). No file of mine has any.

---

### 10.2.5 D19 INSTRUMENTATION — OpenD gateway provenance + failure correlation ✅

**ROOT CAUSE (of the observability gap, not of a provider outage):**

`qot_svr_ip_addr` is **`GetGlobalState` field 13** — OpenD's own authoritative report of which
upstream quote gateway it is talking to. It was decoded correctly in `protocol.rs` all along. Every
live-app call site read only `qot_logined` and `market_us` and **discarded the endpoint**
(`client.rs` × 3). Only the offline probe (`raw_probe.rs`) ever printed it. The existing
`global_state_parses` unit test never set field 13, so nothing noticed.

The consequence: when a session died, Dizer could not tell a dead OpenD from a sick rotating
endpoint, a quota problem, or an auth problem — because it had thrown away the one field that
identifies the endpoint.

**INSTRUMENTATION:**

New module `src-tauri/src/moomoo/gateway_diag.rs` — deliberately free of Tauri/Tokio so its
checks can be *executed for real* by `src/bin/gateway_diag_conformance.rs` (this machine cannot
launch `cargo test --lib`: `STATUS_ENTRYPOINT_NOT_FOUND`). `#[cfg(test)]` wrappers call the same
functions, so the two runners cannot drift.

It **observes and records only**. No retry change, no reconnect change, no OpenD restart, no
upstream selection, no endpoint blacklist. D19 is instrumentation-first and the evidence does not
yet justify automatic failover.

| Piece | Where it hooks in |
|---|---|
| `GatewayIdentity` (endpoint, local hop, quote login, server ver, market session, generation, ts) | `open_connection`, at the handshake |
| `GatewayTracker` → one `OPEND_GATEWAY_CHANGED` event per **real** rotation | `open_connection` |
| `RequestRateWindow` (30s rolling history / snapshot / subscription / total / quota-relevant) | `rpc()` — the single outbound funnel |
| `RecentFailures` (which distinct operation classes failed in 30s) | `note_failure` |
| `Timeline` (fixed-capacity ring, 256 entries) | session start/end, gateway observed/changed, RPC sent/failed |
| `classify_failure` + `Basis` | `note_failure` |
| `FailureProvenance` → one structured line per failure | `note_failure` |
| `qotSvrIp` / `gatewayChanges` / `sessionGeneration` on the snapshot | `build_snapshot` |

**GATEWAY IDENTITY:**

Captured **from the provider's own field**, never inferred from unrelated sockets.

| Field | Source | Honest handling |
|---|---|---|
| upstream gateway IP | `GetGlobalState.qot_svr_ip_addr` (field 13) | authoritative |
| upstream gateway port | — | **`None`.** OpenD does not report it. Left absent rather than back-filled from the local endpoint or guessed; a confident wrong port in provenance is worse than an absent one |
| OpenD local endpoint | `GATEWAY_HOST`/`GATEWAY_PORT` | `127.0.0.1:11111` |
| quote login state | `GetGlobalState.qot_logined` | `LOGGED_IN` / `LOGGED_OUT` / `UNKNOWN` |
| entitlement | `has_realtime` | `REALTIME` / `NONE` |
| session generation | incremented at the `run_session` boundary | monotonic |
| timestamp | `now_ms()` | — |

**FAILURE CLASSIFICATION:**

`LOCAL_OPEND_UNAVAILABLE` · `QUOTE_LOGIN_FAILURE` · `UPSTREAM_GATEWAY_FAILURE` ·
`RATE_LIMIT_OR_REQUEST_OVERLOAD` · `SUBSCRIPTION_REJECTION` · `NETWORK_TRANSPORT_FAILURE` ·
`UNKNOWN`

Every classification carries a `Basis`:

* `OBSERVED` — the provider or the local socket stated it directly.
* `EVIDENCE_ONLY` — a strong inferred pattern, consistent with the class, not establishing it.
* `INSUFFICIENT` — nothing specific was supported.

**`UPSTREAM_GATEWAY_FAILURE` is structurally only ever `EVIDENCE_ONLY`.** A client cannot observe
the upstream server's internal health, so the type system makes the honest answer the only one
available. Check **N** enforces this across several evidence shapes.

Precedence (order decides real cases, so it is documented): local unreachable → auth-shaped →
provider-stated rate → locally-measured rate over threshold → subscription-only rejection →
**upstream (≥2 channels, known stable gateway, quote login healthy)** → transport-shaped →
`UNKNOWN`.

Guards that prevent a false upstream verdict, each with its own check:

* one failing channel is not a pattern (**M**, **K**)
* an **unidentified** endpoint is not attributable — including `Some("")` (**M8**)
* an endpoint **rotating** in the window is a transition, not a degraded gateway (**K**)
* **push decode failures are excluded** from attribution entirely — a frame we failed to parse
  proves something about the data or our parser, never about gateway health (**R**)

**REQUEST-RATE TELEMETRY:**

30s rolling counts for `history`, `snapshot`, `subscription`, `total`, and `quotaRelevant`
(history + snapshot — the classes that consume OpenD's historical quota). Classified **by protocol
id inside `rpc()`**, the one funnel every outbound frame passes through, so coverage is complete
by construction and cannot silently miss a request type added later. Keepalives are excluded from
the quota signal on purpose: they are transport maintenance, not demand.

`DEFAULT_QUOTA_HYPOTHESIS_THRESHOLD = 60` is a **hypothesis generator, never enforcement**. The
real quota is account/feed dependent and this build does not pretend to know it. **Nothing here
ever deliberately approaches a provider limit** — that would be an availability experiment run
against a third party.

The window is time-bounded *and* hard-capped at 4,096 entries, because a time window alone does not
guarantee bounded growth under a burst.

**BOUNDED TIMELINE:**

Fixed-capacity ring buffer, 256 entries, evicting oldest. Reconstructs the 30s before a failure
and the 30s after. Records `SESSION_START`, `SESSION_END`, `GATEWAY_OBSERVED`, `GATEWAY_CHANGED`,
`RPC_SENT` (history/snapshot/subscription only), `RPC_FAILED`. Evictions are **counted**, never
silently lost.

The bound is deliberate: unbounded logging would trade the problem this task exists to diagnose
(D1's log flood) for a new one. Check **H** pushes 10,000 events through a 256 buffer.

**TEST PROOF:** 18/18 `[DETERMINISTIC TEST]`, executed for real by `gateway_diag_conformance`
(A–L from the brief, plus M–R for the guards and the decode proof):

| Check | What it proves |
|---|---|
| A | identity captured; upstream port honestly absent |
| B | a rotation emits **exactly one** `OPEND_GATEWAY_CHANGED` with old/new/generation/login |
| C | 500 observations of one endpoint → **zero** events (no heartbeat flood) |
| D/E/F | history / subscription / snapshot failures each carry gateway + session + symbol + capability + login provenance |
| G | rolling counts correct, including quota-relevant and ageing-out |
| H | 10,000 events into 256 slots → bounded, newest kept, oldest evicted, `dropped > 0` |
| I | quote-login failure is its own class |
| J | local-OpenD-unavailable is its own class |
| K | bare `Network interruption.` → **not** upstream; unknown/rotating endpoints → **not** upstream |
| L | old-generation failure cannot contaminate current health; `staleSession=true` reaches the record |
| M | the real multi-channel signature → upstream, `EVIDENCE_ONLY`, self-caveated |
| N | upstream can **never** be reported as proven |
| O | every protocol id classified; keepalives excluded from quota |
| P | 5 sub failures are **one** channel; failures age out; bounded under a storm |
| Q | **field 13 decodes and reaches provenance** — the end-to-end proof the discard is fixed; all three observed endpoints survive |
| R | push decode failures cannot manufacture an upstream verdict |

**MUTATION PROOF:** 9/9 caught `[DETERMINISTIC TEST]` — change event suppressed (B); same-gateway
dedup removed (C); one channel enough for upstream (M, K); upstream basis claimed as proven (M,
N); stale-generation check inverted (L); timeline unbounded (H); history not counted (G);
unknown-gateway guard removed (K); push attribution allowed (R). Restored tree: **18 passed, 0
failed**.

**LIVE PROOF:** **`PENDING LIVE SESSION` — runtime verification BLOCKED.** OpenD was down
(`port 11111 = 0`, 0 processes) for this entire task and was **NOT restarted**. Every claim above
is `[CODE INSPECTION]` or `[DETERMINISTIC TEST]`. Nothing here is `LIVE PROVIDER VERIFIED`.
Instrumentation begins collecting evidence automatically the moment OpenD is naturally available;
no further change is needed for that.

**KNOWN GATEWAYS:** three upstream quote endpoints observed across live sessions — `49.51.78.184`,
`43.153.233.241`, `49.51.78.96` `[LIVE PROVIDER]` (from the prior audit's captures). All three are
now proven to decode through field 13 (check Q). Moomoo load-balances them; Dizer does **not**
control which one is chosen.

**CAUSE OF PRIOR DISCONNECTS: `NOT PROVEN`.**

The prior hypothesis was `UPSTREAM ENDPOINT FAILURE` (endpoint rotated; `Network interruption.`
hit snapshot + history + all subscriptions simultaneously). That remains the **leading
hypothesis**, and D19 is built to test it. But the required instrumented timeline
(T−30s → failure → T+30s) **does not exist** for those sessions, because the endpoint identity was
being discarded at the time. A correlated pattern on a stable endpoint is `EVIDENCE_ONLY` by
construction, and the alternative (`OPEND QUOTA`) has never been excluded — which is exactly why
the request-rate telemetry exists. **No causation is claimed.**

**REMAINING RISK:**

1. **Unverified at runtime.** Nothing has been observed with instrumentation live. The first real
   OpenD session is the actual test of this work.
2. **The upstream port is still unknown.** OpenD does not report it, so provenance identifies the
   endpoint by IP only.
3. **`quota_hypothesis_threshold = 60` is a guess**, not the real OpenD quota. A false positive
   raises a rate *hypothesis* (`EVIDENCE_ONLY`); a false negative loses a correlation. It must be
   re-derived from observed behaviour, not tuned until a verdict appears.
4. **`cargo test` cannot execute on this machine**, so all Rust verification runs through the
   standalone conformance binary; `#[cfg(test)]` wrappers exist but are unrun here.
5. **Upstream attribution is deliberately conservative** and will under-report rather than
   over-report. A genuine single-channel upstream fault will classify `NETWORK_TRANSPORT_FAILURE`.
   That is the intended trade.
6. **`push` decode failures carry provenance but cannot support an upstream verdict**, so a real
   upstream fault visible only through corrupt pushes will not be caught by this rule.
7. **`moomoo` is `pub` in `lib.rs`** (visibility only, mirrors `webull`) so the conformance binary
   can execute the real code.
8. **Classification is client-side only.** It cannot see OpenD's own logs or quota state.

**NEXT:** run **one controlled live RTH end-to-end market-data truth session**, capturing the
first real `OPEND_GATEWAY_CHANGED` events and the first real failure provenance lines. That
session either confirms the `UPSTREAM ENDPOINT FAILURE` hypothesis or eliminates it — and until it
runs, the cause of the prior disconnects stays `NOT PROVEN` and no failover should be built.

---

# 11. Failure / recovery findings

### 11.1 Ownership anti-flap behaved correctly under real fault `[RUNNING APPLICATION]`

```
SPY ACCEPT switch NONE -> Webull        reason=no-incumbent (re-seed)
SPY ACCEPT switch Webull -> Moomoo/OpenD reason=incumbent-disconnected (re-seed)
```
Two legitimate transitions, **zero** healthy-to-healthy flips, no oscillation, across a 23-minute RTH run with a real provider disconnect. The architecture from the prior engagement is validated in production conditions. ✅

### 11.2 Defect D1 in detail — logging starvation breaks the fast-paint race

Measured, in order, from one run:

```
backend:  moomoo_get_bars SPY -> 1m=3451 (5411ms) errors=[]     ← genuine data, 5.4 s
frontend: fast_latency SPY stragglers=[Webull]     settled=0/1 settleMs=22351  firstResponse=[]
frontend: fast_latency SPY stragglers=[Moomoo/OpenD] settled=0/1 settleMs=23141 firstResponse=[]
frontend: fast_latency SPY stragglers=[Moomoo,Webull] settled=0/2 settleMs=59985 firstResponse=[]
frontend: seed SPY provider=NONE fetched(1m=0 coverage=0/10)   ← 3451 bars DISCARDED
frontend: render 1 MINUTE sym=SPY series(bars=4 ...)           ← chart has 4 live bars
```

The cap is `2 × fastPatienceMs = 2 × 4_000 = 8_000 ms` (`waitForFastProbes:2933-2951`). **Observed: 22,351 / 23,141 / 59,985 ms — 2.8× to 7.5× over.**

Corroborating measurements:
- **48,517 `boundary-9.render` lines / 25.4 MB in ~23 min = 183 lines/s**
- **4,026 render lines were emitted before the very first stalled seed**
- `boundary-10.l2_provider` `ageMs` grew monotonically to **1,117,731 ms (18.6 min)** while `provider_ts` tracked wall time exactly — **log output lagging reality by 18.6 minutes**

Mechanism `[CODE INSPECTION]`: `rtLog` did `console.log` **plus an unbuffered IPC `invoke('debug_log')` per line, with no rate limit**, and the Rust sink is `eprintln!("[frontend] {msg}")` (`src-tauri/src/lib.rs:48-50`) — an unbuffered synchronous write holding the global stderr lock. Several tags sit in React `useEffect`/render paths (`CandleChart.tsx:307`).

**Classification honesty:** the *stall* is `[LIVE PROVIDER]`-measured and reproducible. The *attribution* to logging is **strongly supported but not isolated** — one seed round stalled 23,141 ms with only 278 render lines in its window, so render volume alone is not a complete explanation. The precise split between IPC queueing and general event-loop starvation is `[NOT PROVEN]`. **The decisive test is cheap** (see §20).

### 11.3 DAILY is structurally empty for the primary provider — defect D8 `[RUNNING APPLICATION]`

`boundary-4.moomoo_normalized: SPY 1m=3451 5m=0 D=0` and `moomoo_get_bars SPY -> 1m=3451 5m=0 D=0` — the Moomoo DAILY channel returns **nothing** because it is filtered out. Meanwhile `render DAILY sym=SPY sources=Moomoo/OpenD raw=1 series(bars=0 ...)`: **the chart displays `sources=Moomoo/OpenD` for a DAILY series containing zero bars.** The provenance label claims a source that supplied no data.

### 11.4 Manual pins and late responses `[DETERMINISTIC TEST]`

Preserved and passing: 17/17 in `HistoricalFastSeed.test.ts` (including the manual-pin-authority test), 12/12 in `HistoricalOwnershipStability.test.ts`, 5/5 in `DailyRefreshPolicy.test.ts`. Late losing requests never steal ownership; pins are absolute and bypass the ownership gate. ✅

### 11.5 The app auto-launches OpenD `[CODE INSPECTION]`

`lib.rs:69-74` spawns `client.ensure_opend()` at startup, which **launches `OpenD.exe` when the gateway is down**. Two consequences:
- An auto-launched OpenD is **not logged in**, which is precisely the "LOGIN REQUIRED" dead-end encountered in the prior engagement.
- Launching spawns a second helper process; the port owner can change.

This is a reliability and operability risk that should be surfaced in the UI rather than attempted silently.

---

# 12. Provider comparison matrix

`[LIVE PROVIDER]` for the measured columns; `[OFFICIAL DOCUMENTATION]` for entitlement columns.

| | Moomoo/OpenD | Webull (sandbox) | Alpaca free IEX |
|---|---|---|---|
| Measured L1 spread (SPY) | 0.03 | **0.01** | 0.11 |
| Measured L1 spread (MSFT) | — | 0.08 | 0.37 |
| Trade venue supplied | ❌ | ✅ | ✅ (IEX only) |
| Trade sequence supplied | ✅ monotonic | ✅ | ✅ |
| Historical 1m quality | ✅ **5,363 clean bars** | ⚠️ **stale 6/7** | ✅ fresh, thin |
| Historical freshness | ✅ current | ❌ hours–days stale | ✅ current |
| DAILY | ❌ filtered | ✅ | ⚠️ **IEX volume 3.2%** |
| Depth | ✅ 30/60 levels | ❌ | ❌ |
| Order count per level | ✅ parsed | ❌ | ❌ |
| Order IDs (L3) | ❌ (US) | ❌ | ❌ |
| Streaming health | ✅ | ✅ | ❌ **406/401 reset** |
| Cost | free (promotion, capital-gated quota) | sandbox creds | free |
| **Role Dizer should give it** | **primary depth + primary history** | **independent L1 witness only** | **DAILY + third-party check** |

---

# 13. Free / cheap provider opportunities

`[OFFICIAL DOCUMENTATION]` throughout. **Recommendation is not "has a free API" — it is "closes a gap this stack actually has."**

| Provider | Cost | What it genuinely adds | Verdict |
|---|---|---|---|
| **Tradier** | **$0** (Brokerage acct) | **Consolidated NBBO + per-side exchange attribution (`bidexch`/`askexch`) + per-trade `exch` + `seq`/`cancel`/`correction`/`session`** | **BEST ADDITION.** Closes the *only* structural gap: nobody here supplies consolidated NBBO. L1 only. |
| Twelve Data Basic | $0 | Real-time US equities | ⚠️ venue class unspecified; only 8 WebSocket credits |
| IBKR Network A+B+C | **$4.50/mo** | Consolidated NBBO via SIP | ⚠️ worse value than Tradier, more account friction |
| Databento | **$125 one-time credit** | **Genuine historical MBO with real `order_id`** | **BEST PROFESSIONAL ADDITION** — validate book reconstruction offline, then stop paying |
| Nasdaq TotalView direct | **$15/mo** non-pro | Genuine live L3 | Future, if a retail vendor appears |
| Alpaca Algo Trader Plus | $99/mo | SIP consolidated | Not worth it while Tradier is $0 |
| Massive / Intrinio / Finnhub / Tiingo / Alpha Vantage | $29–$150/mo | L1 only, no depth | **DO NOT ADD** — none closes a gap Tradier does not |

---

# 14. Tradier recommendation — **TEST FIRST, do not integrate yet**

**Role: independent consolidated WITNESS. Explicitly *not* a canonical AUTO-routing provider.**

### What it would give Dizer

- **Consolidated US quotes across all exchanges** — the one thing no current provider supplies.
- **Per-side exchange attribution** (`bidexch` / `askexch`) — lets Dizer detect *which venue* Moomoo is actually quoting, which is currently unknowable and is the root of the "is Moomoo depth trustworthy" question.
- **Per-trade exchange** + cumulative volume + millisecond timestamps.
- **Timesale stream carries `seq`, `cancel`, `correction`, `flag`, `session`** — the highest-value field set in this entire report for T&S validation. It would let Dizer distinguish a real print from a cancel/correction, which **no current provider can do.**
- Extended-hours accuracy via the dedicated `tradex` stream.
- Both HTTP and WebSocket. Free with a Brokerage account.

### Hard caveats — all `[OFFICIAL DOCUMENTATION]`

1. **Level 1 only.** Official FAQ: *"We offer Level 1 data only."* Tradier **cannot validate depth, queue position, or order IDs.**
2. **Real-time requires a Tradier Brokerage account.** No account → no real-time.
3. **Sandbox is 15-minute delayed and there is no delayed streaming endpoint** — a streaming validator is impossible without a real account.
4. **No intraday bar history** (daily/weekly/monthly only). It validates the live tape, not bars.
5. Historical tick: 5 days, open session only, not in sandbox.
6. Rate limit 120 req/min production.

### Proposed integration shape (design only — **nothing implemented**)

Tradier enters as a **read-only witness** with these constraints:
- **Never** in `AutoDataRouter` candidate lists, **never** eligible for historical ownership, **never** a seed supplier.
- Exposes exactly one capability: `CONSOLIDATED_QUOTE` (§15).
- Its quote is stored **alongside** Moomoo's, never merged or averaged.
- Its only outputs are **data-health states** (§16). It must never emit a trading signal.

---

# 15. Databento / TotalView recommendation — **FUTURE, plus one cheap TEST FIRST**

### What is genuinely available `[OFFICIAL DOCUMENTATION]`

- **MBP-1, MBP-10, MBO, Nasdaq TotalView-ITCH** are all real datasets.
- MBO is genuine L3: `order_id` (uint64, venue-assigned), `action` ∈ `Add`/`Cancel`/`Modify`/`cleaR`/`Trade`/`Fill`/`None`, `side`, `sequence`.
- **The only provider here with a clean three-clock model**: `ts_event` (exchange/matching-engine reported — authoritative), `ts_recv` (capture-server received), `ts_in_delta` (send→receive latency). FPGA + PTP at Equinix NY4, nanosecond precision.
- Snapshot semantics: **synthetic MBO snapshot at the start of each UTC day** (historical) — you must apply it and replay forward; you cannot start mid-stream. Real-time uses periodic exchange snapshots.
- Coverage: 15 exchanges + 30 ATSs, history from 2018-05-01.

### The blocker `[OFFICIAL DOCUMENTATION]`

| Route | Retail individual? |
|---|---|
| Historical MBO, $125 free credit | ✅ **Yes** |
| Historical MBO, from $0.40/GB | ✅ Yes (historical only) |
| Standard $199/mo | Live data but only **1 month** of L2/L3 |
| **Live MBO / TotalView-ITCH** | ❌ **No.** Plus $1,500/mo or Unlimited $4,000/mo, **annual**, and the exchange licence is **"Commercial only" — $1,690/firm + $84.00/user** |
| US Equities Mini | ✅ Only live feed with **instant** personal/non-commercial approval, zero licence fees |

**So: Databento can become Dizer's professional L2/L3 accuracy benchmark, but only offline and retrospectively.**

### Recommendation

**Could it be the benchmark? Yes — for historical validation, not live display.** Use the $125 credit on a high-volatility period to validate offline book-reconstruction and microstructure code against exchange-reported truth, then stop paying. **Do not attempt to build live MBO on Databento as an individual** — commercial licensing makes it a negotiation, not a purchase.

---

# 16. Data-consensus / validation architecture proposal

**Design only. Nothing implemented.** Raw provider data is never modified, merged, or averaged.

### Model

```
   CANONICAL PROVIDER  ── authoritative for paint/render
            +
   INDEPENDENT WITNESSES ── read-only, never authoritative
            +
   ANOMALY DETECTOR ── emits DATA HEALTH only
```

### Witness contract (provider-independent)

```ts
interface WitnessQuote {
  provider: string;
  capability: Capability;        // never a marketing term
  bid: number | null;            // null, never 0
  ask: number | null;
  last: number | null;
  sizeBid: number | null;
  sizeAsk: number | null;
  providerTimestampMs: number | null;
  localReceiveMs: number;
  venue: string | null;          // 'IEX' | 'NASDAQ' | 'ARCA' | null
  session: 'PRE' | 'RTH' | 'ATH' | 'OVERNIGHT' | 'CLOSED' | 'UNKNOWN';
}
```

### Data-health states — **never trading signals**

`HEALTHY` · `DEGRADED` · `SUSPECT` · `STALE` · `UNAVAILABLE`

### Anomaly metrics

| Metric | Definition | Data-health meaning |
|---|---|---|
| `quote_divergence` | max pairwise \|bid−bid\|, \|ask−ask\| across witnesses | above venue-appropriate tolerance → `SUSPECT` on the outlier |
| `last_trade_divergence` | \|last_i − last_j\| | > N ticks → `DEGRADED` |
| `timestamp_divergence` | max spread of provider timestamps | large with stable prices → `SUSPECT` (frozen feed) |
| `update_rate_collapse` | msgs/sec vs rolling baseline | < 20% → `DEGRADED` |
| `frozen_side` | one side's price unchanged over K events while the other moves | → `SUSPECT` on that side |
| `locked_persistence` | bid == ask for > T | → `SUSPECT` (**distinct from `crossed`**) |
| `crossed_persistence` | bid > ask for > T | → `SUSPECT` |
| `historical_fingerprint_mismatch` | FNV-1a over the canonical series differs between runs for the same window | → `UNAVAILABLE` for that source |
| `unexpected_symbol_mismatch` | request symbol ≠ response symbol | → `UNAVAILABLE`, **hard stop** |
| `provider_sequence_anomaly` | seq regress or duplicate | → `SUSPECT` |

### Worked example (from the brief)

```
Moomoo:  bid 5.21  ask 5.22                     <- canonical
Webull:  bid 5.21  ask 5.22
Tradier: bid 5.21  ask 5.22   venue=CONSOLIDATED
=> all agree, all venues consistent            => HEALTHY

Moomoo:  bid 5.24  ask 5.22   ts=T-9s  rate=0.4/s
Webull:  bid 5.21  ask 5.22   ts=T     rate=11/s
Tradier: bid 5.21  ask 5.22   ts=T
=> Moomoo: stale + frozen + divergent         => Moomoo SUSPECT
   Dizer does NOT average. Moomoo stays canonical
   but is flagged, and no signal is emitted.
```

**Implementation note:** the anomaly detector must read from a **passive tap**, never from the canonical write path, or it will reintroduce exactly the dual-authority bug that the previous engagement fixed.

---

# 17. Capability model recommendation — **recommend now, refactor later**

**Recommendation: yes, adopt provider-independent capability names — but do NOT perform the refactor yet.**

The current vocabulary ("Level 2", "Level 3") is used inconsistently across `MoomooMarketDataProvider.ts` comments, the `ticker_type` enum, vendor docs and the app. §7 shows Dizer's "Level 2" is MBP-style aggregated depth from **two venues**, and there is **no L3 at all**. Trading on that ambiguity is how a future agent ends up claiming MBO capability that does not exist.

### Proposed vocabulary

| Capability | Moomoo | Webull | Alpaca | Tradier (future) |
|---|---|---|---|---|
| `L1_QUOTE` | ✅ | ✅ | ✅ | ✅ |
| `CONSOLIDATED_QUOTE` | ❌ | ❓ | ❌ | ✅ |
| `TRADES` | ⚠️ mixed | ✅ | ✅ | ✅ |
| `MBP_DEPTH` | ✅ 30 lvl | ❌ | ❌ | ❌ |
| `MBO` | ❌ | ❌ | ❌ | ❌ |
| `HISTORICAL_1M` | ✅ | ⚠️ | ⚠️ | ❌ |
| `DAILY` | ❌ | ✅ | ⚠️ IEX vol | ⚠️ EOD only |
| `IMBALANCE` | ❌ | ❌ | ❌ | ❌ |

**Sequencing:** introduce the enum as an additive, provider-populated mapping first (no consumer changes, no routing changes). Only after it is populated everywhere should consumers migrate. **This is a naming/foundation change, not an architecture change** — it is safe to do incrementally and does not touch the ownership gate.

---

# 18. Defects found

| ID | Severity | Defect | Evidence |
|---|---|---|---|
| **D1** | **P0** | Unbounded render-path logging starves the event loop; fast-paint race blows its 8 s cap 2.8–7.5×, discards genuinely-fetched history, chart left with 4 bars; log output lags reality by 18.6 min; 25.4 MB / 48,517 lines per 23 min | `[RUNNING APPLICATION]` |
| **D2** | **P0** | `.env WEBULL_ENV=sandbox` — app uses the Webull **sandbox**; its M1 is stale 8 h–27 h for 6 of 7 symbols; sandbox rate limiting (2,050 ms/bar) applied | `[LIVE PROVIDER]` + `[CODE INSPECTION]` |
| **D3** | ~~P1~~ **RESOLVED (as D22)** | 81.8% of classified Moomoo Ticker pushes were excluded from the tape (2.4% proven non-executions, 79.4% unproven `UNKNOWN`) yet rendered as prints; `ticker_type` was parsed but used only as a display label, never as a gate. **FIXED (§10.2.4):** `classify_ticker_type` gates the tape on Moomoo's own 32-value enum; only EXECUTION is admitted; excluded events never touch the tape, forming candle, or volume. UNKNOWN is fail-safe-excluded, **not** claimed to be a non-execution. 11 Rust + 12 TS tests, 3/3 mutations. Live re-capture `PENDING LIVE SESSION` | `[LIVE PROVIDER]` + `[OFFICIAL DOCUMENTATION]` + `[DETERMINISTIC TEST]` |
| **D4** | **P1** | `crossed` computed as `bid >= ask`, misclassifying **locked** books as crossed (10.7% of samples) | `[CODE INSPECTION]` + `[RUNNING APPLICATION]` |
| **D5** | **P2** | Dizer requests 30 depth levels; Futu entitles 60. Half the paid-for depth is discarded | `[LIVE PROVIDER]` + `[OFFICIAL DOCUMENTATION]` |
| **D6** | **P2** | Chart label "VWAP" but the value is always `(H+L+C)/3` — no provider ever supplies `bar.vwap` | `[CODE INSPECTION]` |
| **D7** | **P2** | Alpaca DAILY volume is IEX-only — **3.2% of consolidated** (814,722 vs 25.7 M for SPY). Wrong by ~30× if promoted to canonical | `[LIVE PROVIDER]` |
| **D8** | **P2** | DAILY pane renders `sources=Moomoo/OpenD` with **zero bars** — provenance label claims a source that supplied nothing | `[RUNNING APPLICATION]` |
| **D9** | **P2** | Genuine `KLine.turnover` is parsed and **discarded** — a true volume-weighted VWAP is computable from data already in hand | `[CODE INSPECTION]` |
| **D10** | **P2** | Local machine clock is ~6–7 s behind both providers; every `Date.now()` staleness check is ~7 s optimistic | `[LIVE PROVIDER]` |
| **D11** | **P2** | Alpaca websocket fails (`406 connection limit exceeded` → `401` → reset); its monitoring role is non-functional | `[LIVE PROVIDER]` |
| **D12** | **P3** | Moomoo L1 bid/ask originate from a one-shot warm snapshot and only refresh via depth subscription — implicit coupling, no freshness guarantee | `[CODE INSPECTION]` |
| **D13** | **P3** | `?? 0` defaults make "absent" indistinguishable from "genuine zero" for `lastTradeSize` and `volumeToday` | `[CODE INSPECTION]` |
| **D14** | **P3** | T&S buffer is replaced on provider change — 250 Moomoo prints destroyed on failover | `[RUNNING APPLICATION]` |
| **D15** | **P3** | App auto-launches `OpenD.exe` when the gateway is down, spawning an unlogged-in instance that dead-ends at "LOGIN REQUIRED" | `[CODE INSPECTION]` |
| **D16** | **P3** | Frontend log lines carry **no timestamp**, forcing file-order inference for all sequencing analysis | `[RUNNING APPLICATION]` |
| **D17** | **P3** | Alpaca IEX quote sizes look implausible (PLUG `bsz=11,340,000` at $1.91 ≈ $21 M resting) — needs verification before any size use | `[LIVE PROVIDER]` — **suspicion, unverified** |
| **D18** | ~~P1~~ **RESOLVED** | Moomoo subscription rejects with `"Failed to retrieve US stock overnight session status."` during ATH; the rejection surfaces as `status.errorMessage`, which makes `shouldYieldHistoricalOwnership` return `incumbent-reports-error` — so a **transport wobble can surrender canonical ownership**, and the current-day 1m bar channel silently stops. **FIXED (§10.2.1):** typed health classification; a session decline is `NOT_ELIGIBLE_THIS_SESSION`, which is not a fault, so it cannot demote the provider or surrender ownership. 15 deterministic tests + 3/3 mutations. Runtime reproduction **PENDING LIVE SESSION**. | `[LIVE PROVIDER]` + `[CODE INSPECTION]` + `[DETERMINISTIC TEST]` |
| **D19** | ~~P3~~ **INSTRUMENTED** | Moomoo quote gateway is load-balanced across endpoints (`49.51.78.184` / `43.153.233.241` / `49.51.78.96`); one raised `Network interruption.` on snapshot + history + all subscriptions while others served normally. No endpoint failover or endpoint attribution in Dizer. **INSTRUMENTED (§10.2.5):** root cause of the *observability gap* was `qot_svr_ip_addr` (`GetGlobalState` field 13) being decoded then **discarded** by every live call site, untested. Now captured, one structured event per real rotation, provenance + classification + 30s request-rate telemetry + bounded T±30s timeline on every relevant failure. **No failover built by design.** 18 conformance checks, 9/9 mutations. Live proof `PENDING LIVE SESSION`. **Cause of prior disconnects remains `NOT PROVEN`** | `[LIVE PROVIDER]` + `[CODE INSPECTION]` + `[DETERMINISTIC TEST]` |
| **D20** | ~~P1~~ **RESOLVED** | `timeframeCapability('1m')` recorded request failures under `streamingBars`, but `shouldYieldHistoricalOwnership` reads `historicalBars` — so a genuinely failed 1m **historical** request was invisible to the ownership gate and a broken incumbent kept canonical ownership. **FIXED (§10.2.2):** request failures are attributed by OPERATION, not by timeframe; live/forming bars keep `streamingBars`. 11 tests + 2/2 mutations | `[CODE INSPECTION]` + `[DETERMINISTIC TEST]` |
| **D21** | ~~P1~~ **RESOLVED** | **Router re-selected a transport-faulted provider.** After the ownership gate correctly ACCEPTed `Moomoo → Webull` (`incumbent-transport-error`), the faulted Moomoo was re-crowned. **Two causes:** (1) `AutoDataRouter.isServiceable` never consulted provider health, so a `TRANSPORT_ERROR` provider stayed "serviceable" and hysteresis kept it — while its `+400`/`+500` bonuses (derived from `lastDataAtBySymbol`, non-null only while it owns) outvoted the `−500` fault penalty, `1400 vs 1000`, creating a circular trap a never-delivered challenger could not escape; (2) the seed re-adopted the measured winner into the canonical slot. **FIXED (§10.2.3):** `healthFault` is checked first in `isServiceable` (capability-scoped, `NOT_ELIGIBLE_THIS_SESSION` still non-fault), and the seed's adoption is suppressed for an unserviceable AUTO winner. Manual pins exempt. No cooldown — recovery is evidence-driven. 18 tests + 3/3 mutations | `[DETERMINISTIC TEST]` + `[CODE INSPECTION]` |

**What is *not* broken** — explicitly checked and clean: bar ordering (Webull descending normalised in TS), single-source historical (never merged), no fabricated T&S, no synthesized L2, no price averaging, honest empty channels, correct 04:00 ET VWAP anchor, correct ET day bucketing from session-open stamps, `is_blank` handling, manual-pin authority, late-response ownership protection, historical ownership anti-flap under real fault.

---

# 19. Fixes actually implemented

### F1 — Bounded, lossless logging at the sink (fixes D1)

**File:** `src/market-data/rtLog.ts` (only file modified)

- Per-tag **token-bucket coalescing** for the seven tags known to sit in React render/effect paths: `boundary-9.render`, `boundary-9.fit`, `boundary-8.series_write`, `boundary-9.l1_ui`, `boundary-9.ts_ui`, `boundary-9.vwap_path`, `boundary-10.l2_provider`.
- Budget **40 lines per tag per 5 s window** (≈8/s) — still far denser than any analysis needs; cuts the measured flood by ~95%.
- **Nothing is silently dropped.** Each rolled window emits `[rtLog-window] tag=… emitted=N coalesced=M last=<last suppressed payload>`, so the **tail state of every tag always survives** and total counts are preserved.
- **Audit-trail tags are never limited**: `historical_ownership`, `historical_reroute`, `seed`, `intraday_coverage`, `fast_latency`, `fast_paint_timing`, `chart_input`, `series_write` transitions, `connect-result`, `moomoo_state`.
- `resetRtLogForTest()` seam prevents cross-test window leakage.

**Why here and not at the call sites:** `rtLog` is the single chokepoint every tag passes through, so bounding it cannot be defeated by a new per-frame call site — and it required **no edits to component code**, which matters because `CandleChart.tsx` is dirty in another agent's working set.

**Verification:**
- `tsc --noEmit`: **0 errors attributable to `rtLog.ts`**. Repo total 3 errors, all in another agent's `priceLevelColor.test.ts`.
- `npx vitest run src/market-data`: **21 passed / 1 skipped files, 249 passed / 3 skipped tests** — exactly matching the pre-change baseline.
- Runtime re-measurement of the log volume and the `settleMs` bound: `[PENDING]` — must be re-run in RTH to confirm D1 is actually resolved.

### F2 — `raw_probe` multi-symbol capture (diagnostic capability)

`src-tauri/src/bin/raw_probe.rs`: `SYMBOLS` was hardcoded to `&["SPY"]`. Now symbols come from `argv` and the listen window from `RAW_LISTEN_SECS`. **Defaults are byte-for-byte the previous behaviour**, so any existing invocation is unchanged. Enabled the 7-symbol live capture that produced §5 and §6.

### Not implemented (deliberately)

D2–D17 are **diagnosed, not fixed**. D3 (T&S classification), D4 (locked vs crossed), D5 (30→60 levels), D6/D9 (true VWAP) and D8 (provenance label) are all small and safe — but they change behaviour a concurrent agent may be observing, so they are queued in §20 rather than landed inside a dirty shared tree during a multi-agent session.

---

# 20. Recommended roadmap

### IMPLEMENT NOW

1. **Re-measure D1 after F1** — relaunch during RTH, confirm `settleMs` returns under 8 s, `firstResponse` populates, the seed adopts Moomoo's 3,451 bars, and log volume drops from 25.4 MB to a few hundred KB. **This is the single blocking issue.**
2. **Decide `WEBULL_ENV`.** Either provision production Webull credentials, or formally reclassify Webull as a *sandbox* witness whose history is not canonical-eligible. **Do not leave a sandbox endpoint quietly serving as the historical challenger.**
3. **Surface `.env` provider posture in the UI** — `WEBULL_ENV=sandbox`, `ALPACA_FEED=iex` — so no future agent or user can mistake either for production.

### TEST FIRST

4. **Isolate D1's precise mechanism** — rerun with `rtLog` fully disabled for 60 s of RTH. If `settleMs` returns to ≤8 s, attribution is proven; if not, the stall has a second cause and the log flood is a co-factor. **Cheap, decisive, and it closes the one `[NOT PROVEN]` claim in this report.**
5. ~~**D18 — separate "session not available" from "provider is broken."**~~ ✅ **DONE** (§10.2.1). A `QOT_SUB` rejection naming a *session* (`overnight session status`) is now `NOT_ELIGIBLE_THIS_SESSION` — not a fault — so it cannot set a faulting `errorMessage`, cannot demote the provider, and cannot trigger `incumbent-reports-error`. Ownership is untouched. 15 deterministic tests, 3/3 mutations caught. **Only the live ATH/OVERNIGHT runtime confirmation remains** (`PENDING LIVE SESSION`).
6. ~~**D19 — surface and fail over the quote gateway endpoint.**~~ ✅ **INSTRUMENTATION DONE (§10.2.5); FAILOVER DELIBERATELY NOT BUILT.** `qot_svr_ip` (field 13) is now captured per session, one structured event is emitted per real rotation, and every relevant failure carries gateway + generation + operation + 30s request-rate + classification + T±30s timeline. Failover and endpoint blacklisting were **not** built: the evidence does not yet establish that any endpoint is the cause, and `UPSTREAM_GATEWAY_FAILURE` is structurally `EVIDENCE_ONLY`. **Next: one controlled live RTH truth session** to confirm or eliminate the hypothesis — only then is failover justified.
6a. ✅ **D20 done** — 1m request failures are now attributed to `historicalBars` by OPERATION, so the ownership gate can see them. Live/forming bars keep `streamingBars`.
6b. ✅ **D21 done** — a transport-faulted provider can no longer reclaim or retain a capability on past delivery evidence; recovery is evidence-driven and does not auto-restore ownership (§10.2.3).
7. **Add a timestamp to every `rtLog` line** (fixes D16) — every sequencing conclusion in this report had to be inferred from file order.
8. ~~**D3 — classify T&S records against Moomoo's own `ticker_type` enum**~~ ✅ **DONE (§10.2.4).** The tape is now gated on Moomoo's own 32-value `TickerType` enum at the Rust normalization boundary; only genuine executions are admitted, with the raw value and classified kind preserved for provenance, and per-symbol counters for rejections. A live re-capture to confirm the composition is `PENDING LIVE SESSION`.
9. **D9 — validate that `turnover / volume` lands within the bar's own low/high.** Only then promote `Σturnover / Σvolume` to be Dizer's real VWAP and rename the typical-price fallback accordingly (D6).
10. **D4 — split `locked` from `crossed`** in the depth log; both are anomalies, they are not the same anomaly.
11. **D17 — verify Alpaca IEX quote size units** against a known order before any size-based logic depends on them.
12. **PRE/RTH/ATH session verification** via `tools/session-verify.mjs` — **RTH ✅ and ATH ✅ are now live-verified via direct provider probes (§10.1); the app-side session sweep is still pending.**
13. **Tradier proof-of-concept** (§14): confirm real-time access, then measure whether it actually disagrees with Moomoo on any live symbol. **No integration until it has demonstrated it catches something the current stack misses.**

### FUTURE

12. **Tradier as consolidated witness** once PoC 11 succeeds — witness-only, never in `AutoDataRouter`.
13. **Databento $125 historical MBO** to validate book reconstruction offline. Then stop paying.
14. **Capability enum** (§17) — additive, populated provider-side first, consumers migrate later.
15. **Request 60 depth levels** (D5) once 30→60 is verified not to destabilise the render path *after* F1.
16. **Alpaca Algo Trader Plus ($99/mo)** only if Tradier proves insufficient — not before.

### DO NOT IMPLEMENT

17. **Do not attempt live MBO via Databento** — TotalView-ITCH is "Commercial only", $1,690/firm + $84/user, annual. It is a negotiation, not a purchase.
18. **Do not add Massive / Intrinio / Finnhub / Twelve Data / Tiingo / Alpha Vantage** — all L1-only or IEX-only; none closes a gap Tradier does not, at higher cost and worse attribution.
19. **Do not promote Alpaca IEX to canonical intraday visual data** — now quantitatively justified: 11× wider spread on SPY, 4.6× on MSFT, 5.9× thinner bars on SNDL, 3.2% of consolidated volume.
20. **Do not average, merge, or "correct" provider disagreement.** Preserve each provider independently; disagreeing data is the signal.
21. **Do not label the current feed "Level 3."** It is two-venue aggregated MBP. There are no order IDs for US equities and the entitlement does not provide them.

---

## Remaining live-session tests

### 11.6 Why history loads slowly — measured root causes `[LIVE PROVIDER]` + `[CODE INSPECTION]`

"Slow history" has **four** independent causes, not one. They compound. In descending order of impact:

#### Cause 1 — Webull's rate pacer is a single process-wide serial queue (largest cause)

`src-tauri/src/webull/client.rs:38` declares **one** process-wide mutex:
```rust
static BARS_REQUEST_PACER: OnceLock<tokio::sync::Mutex<Option<Instant>>> = OnceLock::new();
```
with `SANDBOX_BARS_REQUEST_SPACING_MS = 2_050` (line 34) and `PROD_BARS_REQUEST_SPACING_MS = 1_050` (line 33).

**Every Webull historical request — across all symbols, all timeframes, and all three chart panes — is serialized through that single lock.** Because `WEBULL_ENV=sandbox` (D2), the spacing is 2,050 ms, i.e. **twice the production spacing the system was designed around.**

Measured `[LIVE PROVIDER]`: `webull_probe` for 7 symbols took **50,235 ms ≈ 7,176 ms per symbol**.

The arithmetic reproduces the live failures almost exactly:

| Scenario | Predicted | Observed |
|---|---|---|
| 3-symbol fast seed (3 × 7,176 ms) | 21.5 s | **22,351 ms** |
| 2-symbol seed bounded by `SEED_REQUEST_TIMEOUT_MS=65 s` | ~60 s | **59,985 ms** |

This is the **dominant** reason history is slow, and it also explains why the fast-paint cap is exceeded: the cap bounds *waiting*, but every Webull probe is queued behind a serial pacer, so no probe can settle inside 8 s. Confirmed aggravating factor from the app log — `webull_get_bars` returns **10,000 bars** in the deep phase, and 10,000 bars × ~20 bytes per message is far more IPC payload than a chart needs.

**Compounding bug found:** `WebullMarketDataProvider.ts:80` sets `historicalRequestTimeoutMs = 180_000`, while the manager's own `SEED_REQUEST_TIMEOUT_MS` is `65_000` (line 159). **The provider's timeout is 2.7× the manager's**, so a hung Webull request outlives the seed timeout, the 65 s bounds the whole pump, and `reapplyHistorical` begins another cycle at `AUTO_RECHECK_MS = 5_000` (line 196). **A dormant/slow Webull can keep the seed perpetually occupied.**

#### Cause 2 — Moomoo's history quota pacer, which is deliberate and documented

`client.rs:421` `HISTORY_MIN_GAP_MS = 800`, `:438` `HISTORY_BURST = 16`. Moomoo's OpenD enforces a hard **60 history requests per rolling 30 s**, and exceeding it returns `"Maximum 60 times per 30 seconds"` and then fails the socket with `Network interruption` (`client.rs:406-418`). The pacer reserves absolute slots at 1 request per 800 ms after a 16-request burst.

The deep walk pages `reqlines=800` (about one ET trading day per request), so a ~9–10-day deep window needs **11–12 pages**. Measured from the running app `[RUNNING APPLICATION]`:

| Phase | Bars | Duration |
|---|---|---|
| Fast 1m (3 days) | 3,451 | **4.2 / 5.4 / 6.3 s** |
| Fast 1m (repeat) | 3,452 | 2.7 / 3.6 / 4.4 s |
| **Deep 1m (~10 days)** | **8,269** | **22.7 / 24.1 s** |

This is **not a defect** — it is a deliberate trade against a real provider quota, and the code documents the measurement that produced it. But it means **a cold chart is inherently ~5 s to first paint and ~23 s to full depth on Moomoo alone.**

#### Cause 3 — the log flood (D1), which delays *responses*, not requests

D1 does not make requests slow; it delays the delivery of already-fetched data and inflates measured settle times. It is why the metrics looked far worse than the underlying request times, and it is a genuine additional user-visible stall.

#### Cause 4 — the periodic recheck timer

`AUTO_RECHECK_MS = 5_000`. Every 5 s `recheckAutoRouting()` + `recheckProviderRecovery()` run, and a stale canonical series triggers `REVALIDATE` → drop `seedTasks` + `intradaySeedCache` → **re-probe everything**. With a queued Webull pacer (Cause 1) and a ~23 s Moomoo deep walk (Cause 2), a 5 s recheck period can re-issue work faster than it can complete.

#### What to do, in order

1. **Provision production Webull credentials** (or accept sandbox explicitly). Halves the pacer to 1,050 ms immediately.
2. **Lower `WebullMarketDataProvider.historicalRequestTimeoutMs` below `SEED_REQUEST_TIMEOUT_MS`** — a provider timeout must never exceed the caller's bound, or the caller's bound is decorative.
3. **Cap the Webull deep request.** Ask for ~2,000 bars for chart paint, not 10,000.
4. **Do not issue deep backfill and fast paint simultaneously through the same pacer.** Either give deep backfill a separate queue from the paint-critical path, or ensure fast-paint probes are strictly prioritized ahead of deep walks.
5. **Make the recheck interval derive from observed in-flight work** rather than a fixed 5 s — do not re-probe while a seed matching the same (symbol, capability) is still outstanding.
6. Fix D1 (already implemented) so the response path is not starved.
7. **Do not raise `AUTO_FAST_PATIENCE_MS`.** That is the impulse the brief explicitly rules out, and it would not help: the queue, not the cap, is the binding constraint.

### 11.7 Provider decision — should Dizer add more providers?

**Answer: yes, exactly one — Tradier — and for validation only. Adding providers will NOT make history load faster, and no additional provider should be added to fix latency.**

The reasoning is now quantitative rather than a matter of taste:

**Why more providers will not fix slowness.** The slowness is a **Dizer-side serialization** (Cause 1) and a **deliberate quota trade** (Cause 2), plus a self-inflicted stall (Cause 3). None of these is caused by a shortage of providers. Adding a fourth historical source makes it *worse*, not better — each candidate joins the same fast race, and the seed cannot settle until every candidate settles or the patience cap expires. **More candidates lengthen the seed, because the race waits for the slowest.**

**Why Tradier is nonetheless worth adding.** It closes the **one structural gap** that no current provider fills: Dizer has **no consolidated NBBO anywhere**. Moomoo covers Nasdaq + ArcaBook, Alpaca covers IEX only (~3.2% of volume), and Webull's venue class is undocumented. Tradier is consolidated across all US exchanges and uniquely supplies `bidexch`/`askexch`, per-trade `exch`, and — most valuable — `seq`/`cancel`/`correction`/`session` on its timesale stream, which would let Dizer distinguish a real print from a cancel/correction. **Nothing in the current stack can do that.**

**But its role must be witness-only:**
- **NEVER** in the historical candidate list (it has no intraday bars anyway — daily/weekly/monthly only).
- **NEVER** eligible for historical ownership.
- **NEVER** a seed supplier.
- It must not lengthen any race, because it must not be in any race.

**Providers explicitly NOT recommended**, because none closes a gap and all add cost or latency: Massive, Intrinio, Finnhub, Twelve Data, Tiingo, Alpha Vantage (all L1-only and mostly IEX/partial), and Alpaca Algo Trader Plus ($99/mo for SIP, when Tradier is $0 and Webull already covers a second view).

**One genuine addition candidate on merit:** if production Webull credentials are unobtainable, **Alpaca Algo Trader Plus ($99/mo) is the cleanest way to obtain a second *consolidated* historical source** — it would restore the independent challenger role that sandbox Webull cannot credibly fill. That is a *substitution* decision, not an addition.

| Decision | Recommendation |
|---|---|
| Add Tradier? | ✅ **Yes — witness only, never canonical.** Closes the consolidated-NBBO gap. |
| Add anything for speed? | ❌ **No.** Speed is a Dizer-side queue problem. Adding candidates makes seeds slower. |
| Add Databento? | ⏳ Historical MBO validation only ($125 credit), never live. |
| Add Massive/Intrinio/Finnhub/TwelveData/Tiingo/AlphaVantage? | ❌ **No.** |
| Replace sandbox Webull? | ⚠️ Production creds, else Alpaca Plus as a consolidated substitute. |

| Test | Status |
|---|---|
| RTH L1/L2/T&S/historical on 7 symbols | ✅ **DONE** — this report |
| Moomoo PRE (04:00–09:30 ET) | ✅ verified via 329 PRE bars |
| Moomoo **ATH (16:00–20:00 ET)** | ✅ **DONE — live-verified §10.1** (SPY vol 47.7 M, `session=AFTER_HOURS`) |
| Moomoo T&S execution integrity | [OK] **FIXED (D22)** - tape gated on Moomoo's own 32-value TickerType enum; only EXECUTION admitted, so excluded events never reach the tape, forming candle, volume, or L1 last price. Excluded 81.8% = **2.4% proven non-execution + 79.4% UNKNOWN (fail-safe, NOT proven non-execution)**. Live re-capture PENDING LIVE SESSION |
| OpenD gateway provenance / failure attribution | [OK] **INSTRUMENTED (D19)** - `qot_svr_ip_addr` (GetGlobalState field 13) was decoded then **discarded** by every live call site; that was the observability gap. Now captured per session, one event per real rotation, and every relevant failure carries gateway + session generation + operation + 30s request-rate + classification + bounded T±30s timeline. **`UPSTREAM_GATEWAY_FAILURE` is structurally `EVIDENCE_ONLY`** and `Cause of prior disconnects = NOT PROVEN`. **No failover built by design.** 18 checks, 9/9 mutations. Live verification BLOCKED (OpenD down, not restarted) |
| 1m historical failure attribution to the ownership gate | ✅ **FIXED (D20)** - request failures are historicalBars by OPERATION; the gate can see them; live-stream failures stay streamingBars |
| Router failover onto a transport-faulted provider | ✅ **FIXED (D21)** - isServiceable now checks current health first, so a faulted incumbent cannot retain the capability on past-delivery bonuses; seed adoption suppressed for unserviceable AUTO winners; recovery is evidence-driven |
| Moomoo ATH/OVERNIGHT subscription robustness | ✅ **FIXED (D18)** — session declines are now `NOT_ELIGIBLE_THIS_SESSION`, never a provider fault; ownership is not surrendered (§10.2.1). Live ATH runtime confirmation still `PENDING LIVE SESSION` |
| Moomoo history call during ATH | ⚠️ **FAILING** — `NN_ProtoRet_TimeOut` / `NN_ProtoRet_ByDisConnOrCacnel` on every ATH attempt; worked reliably during RTH |
| App-side PRE/RTH/ATH sweep via `session-verify.mjs` | ⏳ pending |
| Alpaca streaming recovery | ⛔ **BLOCKED** — `406 connection limit exceeded` |
| Webull production-environment history | ⛔ **BLOCKED** — sandbox creds only |
| Moomoo controlled process-kill failover under a painted chart | ⛔ **BLOCKED** — needs a logged-in OpenD |
| Cross-provider simultaneous quote divergence over a full session | ⏳ pending Tradier |
| D1 isolation test (`rtLog` fully off) | ⏳ next action |

## Files referenced

`src/market-data/rtLog.ts` (modified) · `src/market-data/MarketDataSubscriptionManager.ts` · `src/market-data/moomoo/MoomooMarketDataProvider.ts` · `src/market-data/moomoo/types.ts` · `src/market-data/CapabilityRouting.ts` · `src/market-data/historicalBars.ts` · `src/market-data/barAggregation.ts` · `src/market-data/AutoDataRouter.ts` · `src/indicators/calculations.ts` · `src/components/charts/CandleChart.tsx` · `src-tauri/src/lib.rs` · `src-tauri/src/moomoo/protocol.rs` · `src-tauri/src/moomoo/client.rs` · `src-tauri/src/webull/client.rs` · `src-tauri/src/bin/raw_probe.rs` (modified)

**Captured evidence:** `C:\Users\jesse\AppData\Local\Temp\opencode\audit\` — `SPY_RTH_capture.log` (2,343 lines, Moomoo raw), `webull7.out.log`, `alpaca7.out.log`, `app_rth.err.log` (64,079 lines / 25.4 MB, running application), `app_rth_copy.log`
