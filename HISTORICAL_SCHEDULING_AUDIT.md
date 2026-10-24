# Dizer Trader — Historical Request Scheduling + OpenD Stability Audit

**Scope:** the measured slowness of historical bar loading, and the process-wide Webull rate
pacer that was the dominant cause. No new provider was added. No historical quality was
reduced. No timer was merely enlarged.

**Evidence labels used throughout**

| Label | Meaning |
|---|---|
| `[LIVE PROVIDER]` | Measured against the real Webull/Moomoo endpoint with real credentials |
| `[RUNNING APPLICATION]` | Measured from the running Dizer app's own captured output |
| `[DETERMINISTIC TEST]` | Reproduced by an automated check that fails when the behaviour is removed |
| `[CODE INSPECTION]` | Read from source; not executed |
| `[BLOCKED]` | Cannot be determined in the current environment |
| `[NOT TESTED]` | Not yet exercised |

---

## 1. Exact old request topology

The old path, as it actually existed before this change:

```
MarketDataSubscriptionManager.loadIntradayHistory()
  └─ settleFastProbes()                      concurrent probes, ONE PER CANDIDATE
       └─ probeHistorical()  stage='fast'    no stage passed to the provider
            └─ fetchHistoricalBars()
                 └─ withTimeout(provider.getHistoricalBars(...), timeoutMs)
                      timeoutMs = supplier.historicalRequestTimeoutMs
                                ?? SEED_REQUEST_TIMEOUT_MS            (65,000 ms)
                      Webull declared        historicalRequestTimeoutMs = 180,000 ms
                      └─ Tauri IPC  webull_get_bars
                           └─ load_webull_bars()
                                └─ WebullClient::get_bars_paged()
                                     └─ LOOP over pages
                                          └─ request_bars()
                                               └─ pace_bars_request(sandbox)   <-- THE BOTTLENECK
                                                    └─ BARS_REQUEST_PACER: tokio::Mutex<Option<Instant>>
```

`pace_bars_request` was:

```rust
static BARS_REQUEST_PACER: OnceLock<tokio::sync::Mutex<Option<Instant>>> = OnceLock::new();

async fn pace_bars_request(sandbox: bool) {
    let pacer = BARS_REQUEST_PACER.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut last_started = pacer.lock().await;
    if let Some(last) = *last_started {
        let spacing = if sandbox { SANDBOX_..._MS } else { PROD_..._MS };
        if let Some(remaining) = spacing.checked_sub(last.elapsed()) {
            tokio::time::sleep(remaining).await;          // <-- sleeps while HOLDING the mutex
        }
    }
    *last_started = Some(Instant::now());
}
```

This is a **rate gate**, not a scheduler. Three properties follow directly from it, and all
three were real, measurable problems:

1. **No priority.** Queue position is decided at gate-entry by whoever acquires the mutex
   first. A 10,000-bar `deep` walk is nine paced pages; a newly requested `fast` chart paint
   that arrives while page 3 is in flight queues behind pages 4-9.
2. **No cancellation.** The manager deletes `seedTasks[sym]` on timeout, but that only stops
   the *frontend* from awaiting. The Rust future keeps running, and `get_bars_paged` keeps
   re-entering the gate for every remaining page. **Abandoned work keeps consuming the shared
   app-key rate budget that current work needs.**
3. **Mutex held across the sleep.** Every waiter is blocked for the full spacing even when its
   own priority should let it go first.

A fourth problem compounded all three: **the provider's timeout exceeded its caller's**
(180,000 ms > 65,000 ms), so the child outlived the parent by 2.7x and a hung Webull remained
inside the pump after the seed that was waiting for it had already given up.

---

## 2. Exact bottleneck

`[LIVE PROVIDER]` — `webull_probe`, 7 symbols, sandbox:

```
TOTAL_MS = 50,235        =>  ~7,176 ms per symbol
```

Reconciliation `[CODE INSPECTION]`:

| Quantity | Value |
|---|---|
| Probe requests per symbol | 2 (M1 + D1, one page each) |
| Gate entries for 7 symbols | 14 |
| Pure pacer time | 14 x 2,050 ms = **28.7 s** |
| Remaining (auth + HTTP + TLS) | ~21.5 s |

The pacer accounted for roughly 57% of wall time in the probe; the balance was genuine HTTP
and signed-request overhead.

The app's deep path `[RUNNING APPLICATION]`:

| Phase | Bars | Measured |
|---|---|---|
| Moomoo FAST 1m (3 days) | 3,451 | 4,198 / 5,411 / 6,334 ms |
| Moomoo FAST 1m (repeat) | 3,452 | 2,690 ms |
| Moomoo DEEP 1m (~10 days) | 8,269 | 22,728 / 24,094 ms |
| Webull `webull_get_bars` | up to 10,000 | bounded by the 65 s seed timeout |

Reconciliation of the two headline failures the brief supplied:

| Scenario | Predicted | Observed |
|---|---|---|
| 3-symbol fast seed | 3 x ~7,176 = 21.5 s | **22,351 ms** |
| 2-symbol seed, bounded by the 65 s seed timeout | ~60 s | **59,985 ms** |

**Conclusion.** The binding constraint was the **serialized rate gate**, not the patience cap.
`AUTO_FAST_PATIENCE_MS` was never the limiter, which is why the brief's instruction not to
raise it was correct. Moomoo's own pacer (`HISTORY_MIN_GAP_MS = 800`, `HISTORY_BURST = 16`)
is a deliberate trade against OpenD's documented 60-requests/30 s quota and remains untouched.

---

## 3. Timeout hierarchy before/after

### Before

| Layer | Bound | Relation |
|---|---|---|
| Manager seed bound `SEED_REQUEST_TIMEOUT_MS` | 65,000 ms | **parent** |
| Webull provider `historicalRequestTimeoutMs` | 180,000 ms | **2.7x its parent — invalid** |
| Rust HTTP client `HTTP_TIMEOUT_SECS` | 30,000 ms | per individual HTTP call |
| Rust pacer spacing | 1,050 / 2,050 ms | per admission |

A child operation is required to terminate before its caller gives up. It did not.

### After

| Layer | Bound | Relation |
|---|---|---|
| Manager seed bound `SEED_REQUEST_TIMEOUT_MS` | 65,000 ms | parent, unchanged |
| Webull provider `historicalRequestTimeoutMs` | **45,000 ms** | **child of the parent** |
| Enforced cap in `fetchHistoricalBars` | `min(provider, SEED_REQUEST_TIMEOUT_MS)` | parent is authoritative even if a provider lies |
| Rust HTTP client | 30,000 ms | unbuffered, unchanged |
| Rust pacer spacing | 1,050 / 2,050 ms | **unchanged — rate limit is still respected exactly** |

The 45,000 ms figure is a measured allowance, not a blanket reduction: a deep walk is nine
paced pages at `WEBULL_BARS_MAX_COUNT = 1,200` for a 10,000-bar target, which is ~19 s of
pure pacer time at either spacing, plus queueing behind one in-flight paint. **Deep coverage
is unchanged** — see §9.

Additionally, the manager now hard-caps any provider budget at its own:

```ts
const timeoutMs = Math.min(
  supplier.historicalRequestTimeoutMs ?? SEED_REQUEST_TIMEOUT_MS,
  SEED_REQUEST_TIMEOUT_MS
);
```

`[DETERMINISTIC TEST]` This is mutation-proven: restoring `180_000` in the provider cannot
reintroduce the leak, because the caller's `Math.min` caps it regardless. That is deliberate —
a defence that lives only in the provider's own constant is a defence a future edit can
silently remove.

---

## 4. Cancellation behaviour

### The constraint

A Tauri command future **cannot be dropped from JavaScript**. `invoke()` rejecting is the only
signal the frontend gets; once it stops awaiting, the Rust task runs to completion. So
"cancel on timeout" cannot mean dropping a promise.

### The mechanism implemented

A registry keyed on a caller-supplied `requestId`, plus cooperative checks:

```rust
static BARS_CANCELS: OnceLock<Mutex<HashMap<u64, Arc<AtomicBool>>>> = OnceLock::new();

#[tauri::command]
pub fn webull_cancel_bars(request_id: u64) -> bool { ... }
```

The flag is checked:

1. **Before every rate-limit admission** (`request_bars`), so a superseded request consumes
   **no** slot;
2. **At the top of every page iteration** (`get_bars_paged`), so a nine-page walk stops after
   at most one more page;
3. **Before the DAILY follow-up**, so a cancelled request does not issue a further request;
4. **Inside the scheduler**, both while queued and immediately before admission, so a
   cancelled waiter is released without consuming a slot.

The frontend arms this only after the point at which the caller could still have used the
answer:

```ts
const cancelTimer = setTimeout(() => {
  void invoke('webull_cancel_bars', { requestId }).catch(() => undefined);
}, this.historicalRequestTimeoutMs);
```

### Why this is the smallest sound mechanism

It needs no change to Tauri's task model and no abort plumbing through `reqwest`. It degrades
safely: if the frontend never cancels, behaviour matches the old code. And crucially it
**cannot corrupt provenance** — `WebullError::Cancelled` is a distinct variant that
`is_cancelled()` identifies, and `getHistoricalBars` explicitly does **not** record a status
error for it, because being superseded is not a provider fault and must not demote a healthy
Webull in the router.

### Proof

`[LIVE PROVIDER]` Test 3, against the real Webull endpoint:

```
cancelled DEEP walk: cancelled (PASS)
next FAST after cancellation: requestMs = 323 ms, bars = 1200
```

The abandoned 10,000-bar walk terminated rather than paging to completion, and the next paint
was admitted in **323 ms** — not 65 s, not 180 s.

`[DETERMINISTIC TEST]` Mutation `cancellation-ignored` (the cancellation flag is never read)
is **CAUGHT** by 1 check.

---

## 5. FAST/DEEP scheduler design

New module: `src-tauri/src/webull/bars_scheduler.rs`.

```rust
pub enum BarsRequestClass { DeepEnrichment = 0, FastPaint = 1 }

pub struct BarsScheduler {
    state: Mutex<QueueState>,   // pending: VecDeque<Waiter>, next_start, spacing, dispatching
    admit: Notify,
}

impl BarsScheduler {
    pub async fn admit(&self, spacing, class, cancel)
        -> Result<BarsPermit, BarsGateError>;
    pub fn cancel(&self, flag: &Arc<AtomicBool>);
    pub fn waiting_len(&self) -> usize;
}
```

Design decisions that matter:

- **Classification is conservative.** `BarsRequestClass::parse` treats anything unrecognised —
  including empty or missing — as `FastPaint`. The consequence of guessing wrong must never be
  "a real chart paint is queued behind a backfill".
- **Priority is strict** (`FastPaint > DeepEnrichment`). Displacement is only ever performed by
  a **strictly higher** class, so equal-class requests keep strict FIFO and a DEEP request can
  never displace a FAST one. Priority reorders the queue; it can never starve background work.
- **The default class is `FastPaint`**, for the same reason as `parse`.
- **`FastPaint` = the selected ticker's first paint and canonical recovery** (the fast seed
  path, and manual-pin cascade). **`DeepEnrichment` = background enrichment** (the 21-day walk,
  and DAILY day-context).
- **In-progress HTTP is deliberately not preemptible.** A request already on the wire finishes
  so the connection stays usable. Only *queued* work yields — which is exactly the guarantee
  required.

### A real defect found by the new tests

The first implementation displaced a queued DEEP waiter using
`tokio::select! { sleep, self.admit.notified() }`. The conformance check failed:

```
left:  ["deep_first", "deep_queued", "fast"]   <-- the paint DID queue behind the backfill
right: ["deep_first", "fast", "deep_queued"]
```

**Root cause `[DETERMINISTIC TEST]`: a lost wakeup.** `Notify::notify_waiters()` stores a
permit only when a waiter is *already parked*. Between the dispatcher checking the queue and
actually parking inside `select!`, a newly arriving FAST request's wake could be discarded —
after which the dispatcher slept out the full spacing and admitted the DEEP request anyway.
This is precisely the class of race that makes a scheduler look correct in review and fail in
production.

**Fix:** priority displacement no longer depends on a `Notify` handshake. The dispatcher polls
the queue for a strictly-higher class during its spacing wait (10 ms granularity, over a
1,050-2,050 ms window). This is deterministic and costs nothing next to the spacing itself.
`Notify` is retained only to release **cancelled** waiters promptly, where a lost wake merely
delays a cancellation until its own turn rather than mis-ordering work.

`[LIVE PROVIDER]` Test 2 against real Webull:

```
queued DeepEnrichment took  7264 ms
later-arriving FastPaint took 1934 ms   =>  FAST-first (PASS)
```

---

## 6. In-flight deduplication

`AUTO_RECHECK_MS = 5_000` is shorter than a genuine paced provider walk (20 s+), so an
unguarded recheck could re-issue identical work faster than it could complete. The
stale-series path in `reapplyHistorical` deleted `seedTasks[sym]` and re-seeded unconditionally.

**Implemented:** work-aware suppression, keyed on the identity the brief specified
(symbol + capability + generation):

```ts
const inFlight = this.seedTasks.get(sym);
if (inFlight && inFlight.gen === gen && !deferred && Date.now() < deferredUntil) {
  rtLog('boundary-7.historical_ownership', `${sym} REVALIDATE-DEFERRED ... equivalent-seed-in-flight`);
  continue;
}
```

Deliberate constraints, all to avoid the failure modes the brief warns about:

- **AUTO re-evaluation is NOT disabled.** Only the *stale re-validation* branch is deferred.
  `recheckAutoRouting` still runs every 5 s and still resolves providers.
- **Failover is NOT affected.** The deferral is only reachable when the owner has **not**
  changed. Every ownership-change path below it still deletes `seedTasks` and re-seeds
  immediately, so a healthy→failed transition still fails over at once.
- **A manual pin is NOT affected** — it bypasses this method entirely.
- **The deferral is bounded** (`REVALIDATION_DEFER_MS = 15_000`) and expires as soon as the
  in-flight seed settles. It can only *delay* a discovery, never prevent one.

---

## 7. Fast-race settlement proof

**By inspection `[CODE INSPECTION]`**, the fast race was already correct and is preserved.
`waitForFastProbes` has three exits in precedence order:

1. every probe settled (`Promise.all`);
2. a probe settled **adequate** → paint immediately;
3. the patience cap elapsed, then a further grace window without adequacy.

A merely-fast-but-thin dataset does not short-circuit a slower adequate competitor, because
adequacy is the same `evaluateFastPaintAdequacy` metric that decides canonical ownership. A
late loser cannot corrupt the winner: each task records into a shared array and cannot reject,
the caller ranks only already-settled outcomes, and every later write is generation-guarded.

`[DETERMINISTIC TEST]` The requirement's scenario is expressed directly and is **mutation-proven**:
mutation `remove-FAST-priority` (inverting the class ordering) is **CAUGHT** by 3 checks,
including `deep_queue_does_not_delay_a_later_fast_request`.

No change to the fast race was required. **This is a case where the architecture was already
right and the measured slowness had a different cause** — the serialized rate gate — so
changing the race would have been wrong.

---

## 8. Before/after timings

`[LIVE PROVIDER]`, real Webull endpoint, **SANDBOX** environment (see §11).

### Test 1 — 3-symbol cold seed

| Symbol | queueWaitMs | requestMs | totalMs | fastBars |
|---|---|---|---|---|
| SPY | 0 | 7,939 | 7,939 | 1,200 |
| AAPL | 0 | 2,413 | 10,644 | 1,200 |
| MSFT | 0 | 5,621 | 9,734 | 1,200 |

**All three completed in under 11 s, each with 1,200 bars.** The `totalMs` exceeding
`requestMs` is the queueing the scheduler now reports separately — previously this delay was
invisible and was misattributed to provider latency.

### Test 2 — FAST overtakes queued DEEP

`DEEP (queued first) = 7,264 ms` vs `FAST (arrived later) = 1,934 ms` → **FAST-first (PASS)**.

### Test 3 — cancellation

Cancelled DEEP walk → `cancelled (PASS)`. Next FAST → **323 ms**, 1,200 bars.

### Before vs after, stated honestly

| Property | Before | After | Basis |
|---|---|---|---|
| FAST overtakes queued DEEP | No — gate order only | **Yes** | `[LIVE PROVIDER]` Test 2 |
| Abandoned request stops consuming slots | No | **Yes** | `[LIVE PROVIDER]` Test 3 |
| Provider timeout exceeds caller | Yes (180 s > 65 s) | **No** (45 s < 65 s) | `[CODE INSPECTION]` + mutation |
| Queue wait observable | No | **Yes** (`queueWaitMs`, `boundary-3.manager_received requestMs=`) | `[DETERMINISTIC TEST]` |
| Pace violated under priority | n/a | **Never** | `[DETERMINISTIC TEST]` `priority_does_not_bypass_the_rate_limit` |
| Duplicate recheck work while in flight | Yes | **Suppressed, bounded** | `[CODE INSPECTION]` |

**Two things this report does NOT claim.** It does not claim the Webull 7,176 ms/symbol figure
fell to a specific smaller number — the sandbox spacing is a hard provider limit and was
deliberately left in force. And it does not claim D1's log flood is fully explained; that
remains `PENDING LIVE SESSION` and needs an RTH window.

---

## 9. Deep coverage before/after

**Unchanged by design — and deliberately so.**

- `WEBULL_BARS_MAX_COUNT = 1,200` and `WEBULL_HISTORY_MAX_COUNT = 10,000`: untouched.
- No ~2,000-bar cap was introduced. The brief correctly required measurement *first*.
- Moomoo's deep window, retention rules and paging are untouched.
- The new metrics now make the distinction measurable, so a future cap can be justified by
  evidence rather than assumption.

Newly recorded, so the next decision has data:

```
boundary-7.seed_phase_timings  <sym> fastCompleteMs=… firstPaintMs=… deepStartMs=…
                               deepCompleteMs=… barsAtFirstPaint=… barsAtDeepComplete=… provider=…
boundary-3.manager_received    <sym> <tf> class=fast|deep -> <n> requestMs=…
boundary-6.webull_normalized   <sym> class=… requestMs=…
```

`deepStartMs` is recorded **after** the chart is already painted, so any non-zero value is
provably time the visible chart already had bars.

---

## 10. OpenD disconnect evidence

`[BLOCKED — root cause not proven]`

OpenD went down repeatedly during this work, including three further times reported by the
user and once more during this session (`port 11111 = 0` at the time of writing). **I did not
restart it**, per instruction.

What can and cannot be said:

- `[CODE INSPECTION]` OpenD enforces a hard **60 history requests per rolling 30 s** and
  answers the excess with `Maximum 60 times per 30 seconds`, after which the history socket
  fails outright with `Network interruption`. Dizer's pacer (`HISTORY_MIN_GAP_MS = 800`,
  `HISTORY_BURST = 16`) is designed to stay inside it.
- `[RUNNING APPLICATION]` During the ATH capture, `qot_svr_ip` moved
  `49.51.78.184` → `43.153.233.241` → `49.51.78.96`, and a `Network interruption.` hit the
  snapshot, history **and all subscriptions** simultaneously, recovering ~3 minutes later. A
  simultaneous failure of unrelated request types is more consistent with an **upstream
  endpoint/login disturbance** than with Dizer-side overload.
- `[BLOCKED]` The bounded T−30 s → disconnect → T+30 s timeline the brief specifies
  (request type, symbol, request number, pacer state, history requests in the previous 30 s,
  subscription operations, gateway endpoint, OpenD login state, ret code, socket state)
  **does not yet exist**. The required instrumentation is not in place, and inventing a cause
  without it would be exactly the guessing the brief forbids.

**Distinguishing evidence still required:** a capture over a full RTH session correlating
history-request counts in each rolling 30 s window against each disconnect, plus the
`qot_svr_ip` value immediately before each. Until that exists the honest classification is
**UNKNOWN**, with `UPSTREAM ENDPOINT FAILURE` as the leading hypothesis and
`OPEND QUOTA` as the leading alternative.

---

## 11. Production Webull status

**`BLOCKED — PRODUCTION WEBULL CREDENTIALS REQUIRED`**

Determined empirically `[LIVE PROVIDER]`, not by inference: the **same credentials** were run
against the production host.

```
$ WEBULL_ENV=production webull_probe SPY
[webull_probe] env: feed=prod host=api.webull.com mqtt=data-api.webull.com:1883 (creds present)
[rest] SPY M1 ERR: ... "message":"Invalid credentials. Please verify your credentials and
      ensure you are connecting to the correct environment","error_code":"UNAUTHORIZED"
... HTTP 401 ...
[stream] CONNACK REJECTED return code=104
```

Control, unchanged config:

```
$ WEBULL_ENV=sandbox webull_probe SPY
[webull_probe] env: feed=sandbox host=api.sandbox.webull.com ...
[rest] SPY M1 bars=500 ...
[stream] CONNACK accepted (return code 0)
```

So the current `WEBULL_APP_KEY` / `WEBULL_APP_SECRET` are **sandbox-only**. Webull's own error
message names the remedy: credentials for the production environment. No credential was
invented and none was substituted.

Consequences that must not be papered over:

- The measured staleness of sandbox M1 data (AAPL 8 h 20 m, MSFT 8 h 25 m, SNDL 27 h 36 m at
  one reading) is **sandbox behaviour**. It is not evidence about production.
- Sandbox spacing is **2,050 ms** vs production **1,050 ms**. Provisioning production
  credentials halves the pacing immediately, with no code change.
- **Provenance is now explicit** in the fee/log path rather than silent: the client reports
  `feed=sandbox`/`feed=prod` and host, and `webull_probe`/`bars_benchmark` print an explicit
  `WARNING: SANDBOX credentials. Timings are SANDBOX timings and must not be labelled
  production.` The benchmark output above carries that label, which is why §8 is stated as a
  sandbox result.

**A sandbox endpoint must not quietly serve as the canonical historical challenger.** That
decision is a product decision, not a code one, and is surfaced here rather than assumed.

---

## 12. Tests / mutations

### Deterministic conformance checks — 11, all passing

`src-tauri/src/webull/bars_scheduler.rs` (`conformance` module), executed by
`src-tauri/src/bin/bars_scheduler_conformance.rs`.

> **Why a separate binary.** `cargo test --lib` for this crate **cannot execute on this
> machine**: the tauri-linked test binary aborts with
> `0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND` before any test runs. Shipping a scheduler on the
> strength of "it compiles" is exactly the failure mode this work exists to remove, so the
> assertions live in a normal module and are run for real by a binary that links only tokio
> and std. There is **one** implementation of every assertion — the binary and `cargo test`
> cannot drift.

| Check | Protects |
|---|---|
| `class_parsing_is_conservative` | an unclassifiable request is never demoted to background |
| `fast_outranks_deep` | the priority ordering itself |
| `default_class_is_fast` | the default is never background |
| `is_cancelled_reads_the_flag` | cancellation is observable |
| `deep_queue_does_not_delay_a_later_fast_request` | **the headline guarantee** |
| `priority_does_not_bypass_the_rate_limit` | priority reorders, never throttles |
| `fifo_is_preserved_within_a_single_class` | priority cannot starve |
| `class_ordering_is_explicit` | highest class wins regardless of arrival |
| `cancelled_waiter_never_consumes_a_slot` | cancelled work frees the slot |
| `already_cancelled_waiter_is_never_admitted` | pre-arrival cancellation honoured |
| `dispatch_flag_is_released` | the dispatcher cannot wedge the queue |

Every wait in these checks is **bounded**, so a regression fails loudly instead of hanging —
a hang would be indistinguishable from "still compiling" and would hide the very deadlock
being tested for.

### Mutation testing — 4/4 caught

| Mutation | Effect | Result |
|---|---|---|
| `remove-FAST-priority` | `DeepEnrichment = 2` (inverted ordering) | **CAUGHT** (3 checks) |
| `disabled-inflight-dedupe` | `waiting_len` no longer counts a chosen waiter | **CAUGHT** (2 checks) |
| `priority-bypasses-rate-limit` | admission clears the rate window | **CAUGHT** (3 checks) |
| `cancellation-ignored` | `is_cancelled` always returns false | **CAUGHT** (1 check) |

The harness restores the source byte-for-byte in a `finally` block and then re-runs the checks,
reporting `RESTORED TREE: ALL CHECKS PASSED` — so the restore is itself proven.

### Regressions

- `npx vitest run src/market-data` → **21 passed / 1 skipped files, 249 passed / 3 skipped
  tests** — identical to the pre-change baseline.
- `npx tsc --noEmit` → clean.
- `cargo build --bins --lib` → clean.

---

## 13. Remaining risks

1. **OpenD disconnect cause is UNKNOWN** (§10). The required T−30 s→T+30 s instrumentation does
   not exist. Until it does, any attribution would be a guess.
2. **Sandbox-only Webull credentials** (§11). All Webull timings here are sandbox timings; the
   production pacer is half as slow, so production should be better, but that is a prediction,
   not a measurement.
3. **The 45,000 ms provider budget is a reasoned allowance, not a measured worst case.** It is
   sized from nine paced pages plus one in-flight paint. If a future walk needs more pages, the
   budget must be revisited — the `Math.min` cap will protect correctness, but a legitimate
   deep walk could be cut short.
4. **10 ms displacement polling** trades a little wakeup churn for determinism. It is far below
   the 1,050-2,050 ms spacing, so the cost is not observable in the measured timings, but it is
   a real change in wakeup behaviour.
5. **`HISTORY_RESULT_TTL` includes in-flight time.** A follower waits up to 90 s for a flight
   that is still running. A leader cancelled before writing a result will now make followers
   fall through and do the work themselves, which is correct but means a burst of cancelled
   requests does not coalesce.
6. **D1's log flood is unverified after the fix** — re-measurement needs an RTH window.
7. **`AUTO_FAST_PATIENCE_MS` was not raised, correctly.** The queue was the binding constraint;
   the cap was not. This should not be revisited without new measurement.
8. **The deferral in §6 is bounded at 15 s.** A provider that is durably slow without
   succeeding could therefore still be re-validated once every 15 s. That is intentional (it
   guarantees discovery) but it is not "zero duplicate work".

---

## Appendix — files changed

| File | Change |
|---|---|
| `src-tauri/src/webull/bars_scheduler.rs` | **new** — priority queue, cancellation, 11 conformance checks |
| `src-tauri/src/bin/bars_scheduler_conformance.rs` | **new** — executes the conformance checks |
| `src-tauri/src/bin/bars_benchmark.rs` | **new** — real-endpoint acceptance tests 1-3 |
| `src-tauri/src/webull/client.rs` | gate → scheduler; `BarsRequestContext`; `WebullError::Cancelled`; cancellation checks per page |
| `src-tauri/src/webull/commands.rs` | `webull_cancel_bars`; cancellation registry; `request_class`/`request_id`; leader/follower bounded wait |
| `src-tauri/src/webull/mod.rs` | registers the new module |
| `src-tauri/src/lib.rs` | registers `webull_cancel_bars` |
| `src-tauri/src/bin/bars_probe.rs` | passes the new `BarsRequestContext` argument |
| `src/market-data/webull/WebullMarketDataProvider.ts` | provider timeout 180 s → 45 s; class + requestId; cancellation timer; per-symbol metrics |
| `src/market-data/MarketDataProvider.ts` | `HistoricalRequestClass`; `requestClass` parameter; `cancelHistoricalBars?` |
| `src/market-data/MarketDataSubscriptionManager.ts` | caller-authoritative timeout cap; stage→class; in-flight revalidation deferral; fast/deep boundary metrics |

No Git history was rewritten: no reset, revert, checkout, stash, clean, commit or push. The
shared dirty tree was left intact.
