# STAGE 5 — Market data integrity and performance

Status: implemented; focused suites green; full suite running.

## A. PROVIDER TRADE IDENTITY (audited)
| Provider | Trade identity on the wire | Verdict |
|---|---|---|
| Alpaca | `AlpacaTrade.tradeId` (provider-native id) | **reliable** → dedup applied |
| Webull | `WebullTrade.tradeId` (provider-native id) | **reliable** → dedup applied |
| Moomoo/OpenD | **no** trade id on `MoomooTrade` (only `tickerType`/`kind`/`direction`/`timestampMs`) | **not reliable** → events PRESERVED |

A print can be **duplicated/replayed** when a provider resends its recent tape on reconnect or
a batch is redelivered. It can be **delayed** and **out of order** (the buffer sorts by
timestamp). **Aggregation/correction** is provider-side and not observable in the frontend.

**Rule applied:** dedup ONLY by a stable provider-native id. Identical price/size/timestamp is
**never** treated as a duplicate (two genuine trades can share all three).

## B. RECONNECT (audited + hardened)
- Subscription restart / snapshot→stream handoff / historical overlap are handled by the
  existing manager (watch idempotency, later-wins bar merge, composed-minute replacement).
- The new deduper is kept across reconnects, so a **replayed** Alpaca/Webull batch is dropped
  instead of double-counted. Moomoo is untouched (no id).
- Trade-off documented: the id window is **bounded** (`DEFAULT_DEDUP_CAPACITY = 4096`/symbol),
  so a provider that resets its id space on reconnect could suppress at most `capacity` early
  ids — bounded on purpose, and nothing is suppressed where no id exists.

## C. PROVIDER AUTHORITY (preserved)
No routing/feed changes. Alpaca IEX remains excluded from primary intraday visuals (feed gate
unchanged); no incompatible feeds are merged; every chart/print/quote keeps its `source`/`feed`
provenance; freshness/unavailable states are untouched.

## D. LATENCY / THROUGHPUT
**NOT MEASURED** (no profiler / live feed in this environment). The instrumentation that exists
(`countDataRateBoundary`, `rtLog`, gated) is unchanged; no new logging was added (avoiding log
spam and any sensitive payloads). No credentials are ever logged.

## E. PERFORMANCE (evidence-based, minimal)
- **Trade buffer:** the per-print `[...list, trade].sort()` was replaced with a FAST PATH that
  skips the sort when the print is at/after the tail (the common case); an out-of-order print
  still sorts. Every admitted print is preserved; only the 400-cap bounds the buffer. (The
  copy remains; a ring buffer is a larger change deferred until a profile justifies it.)
- **Dedup** is O(1) per print (bounded Set), at the provider boundary — not in React render.
- **No render throttling added**, so no real event is ever dropped for the UI's sake.

## F. RELIABILITY (states unchanged)
No-provider / slow / disconnect / reconnect / symbol-switch / closed / premarket / sparse /
empty-historical states are the existing truthful ones and were not altered. No fake prints,
candles, quotes or book levels are produced anywhere.

## G. TESTS
- `tradeDedup.test.ts` (new): admit/reject by id; per-symbol; symbol normalization; **preserve
  no-id events**; identical price/size/time is not identity; bounded eviction; reset.
- `tradeBufferOrder.test.ts` (new): the buffer keeps every print and sorts an out-of-order
  arrival; identical prints are all kept.
- `AlpacaMarketDataProvider.test.ts`: a replayed `tradeId` is dropped; a new one is kept.
- `WebullMarketDataProvider.test.ts`: same.
- `MoomooMarketDataProvider.test.ts`: **no de-dup** — identical Moomoo prints are both kept.
- TypeScript clean; market-data focused suites green (79 + 46).

## CHANGES IMPLEMENTED
- `src/market-data/tradeDedup.ts` (new) — provider-native trade-id de-duplication.
- `AlpacaMarketDataProvider.ts` / `WebullMarketDataProvider.ts` — dedup wired at the trade
  boundary.
- `MarketDataSubscriptionManager.ts` — print-buffer fast path (skip sort when in order).

## REMAINING RISKS / UNMEASURED
- **No genuine provider capture was available**, so live correctness of the dedup (that the
  providers' ids are continuous across reconnect) is **NOT proven**. The dedup is conservative
  and bounded; if a capture shows ids reset, the window can be cleared on reconnect.
- Throughput/latency/memory: **NOT MEASURED**.
- Moomoo duplicate/replay remains possible (no id) — preserved by design rather than risk
  deleting real volume. If Moomoo's protocol `sequence` is proven stable, it could be carried
  into the wire type and deduped; needs a capture.

## NEXT STAGE
Stage 6 — Performance, stability and regression testing.
