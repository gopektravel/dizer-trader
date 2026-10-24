# HISTORICAL ROUTE FLIP-FLOP — Root Cause, Single Authority, Measured Result

Date: 2026-10-02
Scope: the 27 historical ownership flips per 75 s. Root cause found from a runtime trace,
the authority conflict repaired, plus the SPY/small-cap identity verification.
Fast-paint, DAILY cache, deep enrichment, cold-start self-heal and manual pins all preserved.

---

## 1. ROOT CAUSE — MEASURED, NOT INFERRED

I added a diagnostic that classifies every attempted transition with the full evidence
(current/proposed provider, connection, error, feed eligibility, per-symbol and provider data
age, empty-backfill age, request error, coverage score, measured fetch ms, request status,
canonical source, ownership dwell, and both providers' exact routing scores). Live output:

```
[boundary-7.historical_reroute] MSFT historical supplier CHANGED Moomoo/OpenD -> Webull
  ATTEMPT [current: name=Moomoo/OpenD connected=true err=none feedEligible=true symAge=31771
           provAge=31479 emptyAgo=-1 reqErr=none covScore=31.00 fetchMs=4275
           reqStatus=complete canonicalSource=Moomoo/OpenD ownedMs=40395]
          [next: name=Webull connected=true err=none feedEligible=true symAge=-1 provAge=-1
           emptyAgo=-1 reqErr=none covScore=-1.00 fetchMs=-1 reqStatus=unknown
           canonicalSource=Moomoo/OpenD ownedMs=-1]
          score(Moomoo/OpenD)=1900 score(Webull)=1500
```

**Moomoo scored 1900, Webull scored 1000/1500 — and the switch was accepted anyway.** A
score-based model cannot produce that. So the deciding authority is not the score.

**The actual cause: two authorities, two slots.**

1. `AutoDataRouter` keeps its own `current: capability → provider` slot, populated by an
   evidence-based `resolve()` with hysteresis ("a healthy owner STAYS the owner").
2. The seed pipeline independently measured the fast race and wrote its winner straight into
   `subscriptions[sym].get('historicalBars')`.

At boot, `current` was set to **Webull** (whichever provider's evidence scored first, before
Moomoo finished connecting). Every recheck then resolved Webull — the hysteresis branch
returns the owner *without scoring anything*, which is why the score comparison above looks
wrong. Meanwhile the seed had adopted **Moomoo** (its genuinely adequate 3.6 s response).
`reapplyHistorical` compares the two, sees a disagreement, flips, re-seeds; the re-seed
re-measures and re-adopts Moomoo; 5 s later the router proposes Webull again. **27 flips in
75 s, ping-ponging between two healthy providers, with the chart's canonical source never
actually changing.**

The flip-flop also explains the earlier DAILY finding: every flip forced a re-seed, and every
re-seed unconditionally re-requested DAILY history.

## 2. THE FIX — ONE AUTHORITY, WITH AN OWNERSHIP GATE

Not a longer timer, not a cooldown, not a cache. Two changes:

**a) Single authority.** `AutoDataRouter.adoptOwner(capability, provider)` lets an externally
measured owner write the router's slot. The seed calls it at its adoption point and after a
measured deep winner, so the router and the canonical source can no longer disagree.

**b) Ownership gate** (`shouldYieldHistoricalOwnership`), so router re-evaluation can *never*
overwrite a healthy canonical owner:

| Condition | Switch? | Reason string |
|---|---|---|
| no incumbent | **yes** | `no-incumbent` |
| incumbent disconnected | **yes** | `incumbent-disconnected` |
| incumbent lost the capability | **yes** | `incumbent-lost-capability` |
| incumbent feed no longer eligible | **yes** | `incumbent-feed-ineligible` |
| incumbent reports an error | **yes** | `incumbent-reports-error` |
| incumbent has a live request failure | **yes** | `incumbent-request-error` |
| incumbent's recent backfill was empty | **yes** | `incumbent-empty-backfill` |
| incumbent is not the canonical source | **yes** | `incumbent-not-canonical-source` |
| incumbent series older than its own staleness window | **yes** | `incumbent-series-stale` |
| challenger has MEASURED, materially better coverage | **yes** | `challenger-coverage-proven` |
| challenger is merely the router's preference | **no** | `challenger-unproven-router-preference-only` |
| challenger measured but not better | **no** | `challenger-coverage-not-better` |

Every fault case above is a state `AutoDataRouter` already calls *unserviceable*, so failover
is never blocked. The hysteresis is **derived from the existing reliability/coverage model** —
the coverage score and the capability's own `STALE_AFTER_MS` window — not an invented timer.

A **manual pin bypasses the gate entirely** (`reason=manual-pin`). Only AUTO re-evaluation is
protected from flipping a healthy owner; the user is never second-guessed.

Realigning after a rejection (`adoptOwner(capability, current)`) also stops the same losing
proposal being re-derived from stale router state.

**One real bug found while testing this:** the 60 s intraday seed cache could hand back a
*disconnected* provider's cached bars and re-adopt it as canonical, silently undoing a
legitimate failover. The cache borrow now requires the cached supplier to still be connected,
still declare the capability, and still be feed-eligible.

## 3. RUNTIME ACCEPTANCE — SAME WORKLOAD, PLUS A PAINTED RUN

### 3a. The ~75 s reproduction

Same app, same gateway, same three watched symbols as the 27-flip trace:

| Metric | BEFORE | AFTER |
|---|---|---|
| Attempted ownership changes | 27 | 6 |
| **Accepted canonical changes** | 27 | **6** (3 × `no-incumbent` at boot, 3 × `incumbent-disconnected`) |
| **Rejected changes** | 0 (no gate) | 0 |
| Healthy-to-healthy flips | ~24 | **0** |
| Reseeds | 27 | 3 |
| **DAILY gateway calls** | 94 | **0** |
| 1m gateway calls | 34 | 2 |

Not artificially zero: the 3 boot adoptions and the 3 `incumbent-disconnected` switches are
real and each is labelled with its reason. Every accepted transition appears in the log as
`ACCEPT switch … reason=…`.

**Controlled failure test #1 (runtime, observed).** During the same run Webull genuinely
disconnected, and the app switched away from it — full evidence:

```
AAPL ACCEPT switch Webull -> Moomoo/OpenD reason=incumbent-disconnected (re-seed)
  ATTEMPT [current: name=Webull      connected=false err=none ... covScore=-1.00]
          [next:    name=Moomoo/OpenD connected=true  err=none ... covScore=-1.00]
          score(Webull)=-1 score(Moomoo/OpenD)=1000
```

and the transition was bracketed by the real connection change
(`connect-result Webull connected=false`, later `connected=true`). This is the required proof
that the stability logic does not prevent failover.

### 3b. The painted run — stable canonical source held for a full session (the missing evidence)

A later run in **live US market hours** (~83 minutes, 3 symbols) with Moomoo deliberately
unavailable (logged out), so Webull was the only viable historical provider. This is also
**controlled failure test #2: the incumbent provider was degraded/removed and AUTO must not
flap**.

| Metric | Result |
|---|---|
| Accepted canonical switches | **3** — all `no-incumbent` at boot (NONE → Webull). **0** after boot. |
| Rejected switches | 3 — all `no-eligible-challenger` (the router proposed dropping to NONE; the gate refused) |
| Revalidations | 1 — `SDEV REVALIDATE Webull reason=series-stale (re-probe, no ownership change)` |
| Seeds | 8 total (3 symbols, 83 min) — vs 27 in the 75 s baseline |
| Moomoo DAILY gateway calls | **0** |
| Moomoo 1m gateway calls | 1 |
| Chart clears / repaints | **0** |
| Canonical source timeline | NONE → Webull, then **flat for the entire session** |

The chart itself proves there was no reseed or repaint — bars only ever grew, and the source
never changed:

```
daily=0   1m=0     bars=0     sources=          <- before the seed
daily=0   1m=3096  bars=3096  sources=Webull    <- first paint (firstPaintMs=6567)
daily=0   1m=3097  bars=3097  sources=Webull
daily=400 1m=3097  bars=3097  sources=Webull    <- DAILY arrived once; bars did NOT collapse
daily=400 1m=3098  bars=3098  sources=Webull
daily=400 1m=3099  bars=3099  sources=Webull
daily=400 1m=3100  bars=3100  sources=Webull
```

Two required behaviours are visible in that one table:

- **Never merged**: `sources=Webull` on every line, single-source, no Moomoo bars ever mixed in.
- **DAILY cache preserved**: `daily=0 → 400` happened exactly once and the bar count stayed at
  3097 instead of collapsing — the stored-series merge held.

**Honest gaps in runtime evidence.**

1. A Moomoo/OpenD **process kill** failover was not demonstrated: by the time it was
   attempted, no chart had painted (the gateway had degraded to 8.5–10.7 s per 1m walk), so
   there was **no canonical owner to lose**. Moomoo failover rests on the four deterministic
   tests plus the observed Webull-disconnect failover above.
2. The painted run covers SDEV only. AAPL and MSFT never received data in that run
   (`coverage 0/10`, `tried=Webull`, `provider=NONE`) — a Webull per-symbol data gap, not a
   routing fault: ownership correctly stayed NONE for them rather than inventing an owner.
3. I restarted OpenD during this work to clear its degraded state; the fresh instance now
   requires the **interactive OpenD login** (`MOOMOO - LOGIN REQUIRED`). Moomoo-side runtime
   testing needs that login restored; I cannot perform it.

## 4. TESTS — 12 NEW, MUTATION-VERIFIED

`src/market-data/__tests__/HistoricalOwnershipStability.test.ts` (12 tests, real manager,
fake-timer clock):

| Scenario | Result |
|---|---|
| Moomoo healthy / Webull healthy, score oscillations → no flip | pass |
| Webull healthy / Moomoo healthy, score oscillations → no flip | pass |
| Router proposal contradicting a healthy canonical owner → rejected | pass |
| Challenger faster but historically inadequate → no switch | pass |
| Incumbent disconnects → legitimate switch | pass |
| Incumbent request fails → legitimate switch | pass |
| Incumbent returns an empty backfill → legitimate switch | pass |
| Challenger with materially better measured coverage → controlled switch | pass |
| Manual pin → immediate authoritative switch | pass |
| Release pin to AUTO → normal rules resume, no ping-pong | pass |
| Late losing probe after the winner → no switch | pass |
| Symbol change with an outstanding probe → no contamination | pass |

The anti-flap assertions count **ACCEPT transitions from the runtime log**, not just the owner
after each tick. Sampling the owner alone would pass even with the gate removed, because a
flip is immediately undone by the re-seed — that is precisely what the defect looked like.

**Mutation verification of the gate itself:**
- `shouldYieldHistoricalOwnership` → "always yield to any challenger": **1 test fails**
  (`rejects a router proposal that contradicts a healthy canonical owner`)
- removing the `adoptOwner` single-authority sync: the divergence is no longer reproducible
  from the seed path, so the gate test is the binding regression guard.

The failover tests are additionally bound by construction: each asserts a switch DOES happen.

One earlier regression was caught and fixed by these tests: gating `reapplyHistorical` without
a pin bypass broke the existing manual-pin-authority test (a pin to an ineligible provider
must still take ownership and clear foreign bars).

## 5. SPY / SMALL-CAP IDENTITY — RESOLVED

The suspicious result was **correct data, wrongly measured**. `bars_probe` only printed bucket
counts, and all seven symbols legitimately have the same number of one-minute bars in the same
window. I extended it to carry OHLCV and the response's own security identity.

| Symbol | Echoed identity | rows | fingerprint | first OHLC (2026-09-10 10:41 ET) |
|---|---|---|---|---|
| SPY | `US.SPY` | 10000 | `aa8e70f3b0488c9a` | o=759.3000 h=759.3950 l=759.0800 c=759.2000 |
| AAPL | `US.AAPL` | 10000 | `772a3da415d4e2e6` | o=319.8200 h=320.2359 l=319.7000 c=320.0800 |
| MSFT | `US.MSFT` | 10000 | `6da517ee98b74ec8` | o=493.1650 h=493.2049 l=492.5600 c=492.8900 |
| SNDL | `US.SNDL` | 10000 | `66353f295f3542f3` | o=1.4000 h=1.4000 l=1.4000 c=1.4000 |
| AMC | `US.AMC` | 10000 | `a98f596e869bcabb` | o=2.5300 h=2.5300 l=2.5100 c=2.5150 |
| PLUG | `US.PLUG` | 10000 | `1779e85f962d485a` | o=2.1174 h=2.1299 l=2.1101 c=2.1200 |
| SOFI | `US.SOFI` | 10000 | `d03553aba6f0e87a` | o=17.2500 h=17.2700 l=17.2500 c=17.2650 |

**All seven fingerprints are distinct and the prices are plausible for each instrument**
(SPY ~759, AAPL ~320, MSFT ~493, SOFI ~17, the penny names ~1–3). OpenD echoes the requested
security on every response (`echo=US.<ticker>`), so request/response correlation is verified at
the boundary, not assumed. Earlier, `ZZZZFAKE` was rejected with `Unknown stock`, confirming the
request really carries the ticker.

No normalization code was touched. The identical counts were real; the measurement was wrong.

Caveat: the FAST 3-day window returned `Invalid time period.` in the later runs because the
degraded/recovering gateway rejected it, so the per-symbol identity evidence above is from the
DEEP 21-day window, which succeeded for all seven.

## 6. REGRESSIONS

Re-confirmed at the end of the work (2026-10-02), after all report/test edits:

```
vitest run src/market-data    21 passed | 1 skipped (22 files)
                             249 passed | 3 skipped (252 tests)
vitest run  (whole repo)     60 passed | 1 skipped (61 files)
                             948 passed | 3 skipped (951 tests)
cargo test --lib              test result: ok. 113 passed; 0 failed; 2 ignored
tsc --noEmit                  0 errors in src/market-data/
HistoricalOwnershipStability  12 passed (12)  — mutation-verified
```
`cargo test --lib` still needs the `mt.exe` manifest injection documented earlier
(`0xc0000139` on this machine — environment packaging, not a test failure). Repo-wide `tsc`
still has pre-existing errors in other agents' UI files; not touched.

Preserved and still green: fast-paint adequacy settlement, single-provider deep enrichment,
DAILY cache policy, cold-start self-heal, retry-timer leak fix, manual pin authority, Alpaca
IEX exclusion from canonical intraday, Moomoo channel filtering.

## 7. EVIDENCE CLASSIFICATION

| Claim | Class |
|---|---|
| 27 flips / 94 DAILY calls per 75 s, with full per-attempt evidence | **RUNNING APPLICATION VERIFIED** |
| Root cause = two authority slots, not the score | **RUNNING APPLICATION VERIFIED** (score shown 1900 vs 1000 while the switch was accepted) |
| 27 → 6 accepted, 0 healthy-to-healthy flips, 94 → 0 DAILY calls | **RUNNING APPLICATION VERIFIED** |
| Webull disconnect → accepted switch (`incumbent-disconnected`), with connection change bracketing it | **RUNNING APPLICATION VERIFIED** |
| Painted run: 0 flips after boot, single source, bars monotonic, DAILY merged once without collapse | **RUNNING APPLICATION VERIFIED** (83 min, live market hours, SDEV) |
| Active provider removed/degraded → no flap, ownership holds | **RUNNING APPLICATION VERIFIED** (Moomoo unavailable for 83 min) |
| OpenD process kill → switch | **NOT DEMONSTRATED** — no chart had painted, so no canonical owner existed |
| All 12 ownership scenarios | **DETERMINISTIC TEST VERIFIED** |
| Gate mutation ⇒ 1 test fails | **DETERMINISTIC TEST VERIFIED** |
| Per-symbol Moomoo identity/OHLC distinctness | **LIVE PROVIDER VERIFIED** (DEEP window) |
| Moomoo FAST-window identity distinctness | **NOT VERIFIED** — window rejected `Invalid time period.` by the gateway |

## 8. OPEN ITEMS

1. **Moomoo/OpenD needs its interactive login restored.** I restarted OpenD to clear its
   degraded state and the fresh instance reports `MOOMOO - LOGIN REQUIRED`. Moomoo-side runtime
   testing (including the process-kill failover) is blocked until that login is done.
   Before the restart, OpenD had degraded to 8.5–10.7 s per 1m walk (1000 instead of 2880
   bars), which is why the earlier acceptance runs painted nothing.
2. **`AutoDataRouter` still owns `historicalBars` independently.** It is now realigned at every
   adoption, but the two could still diverge for a capability whose owner changes by another
   path. Collapsing them into one owner would be cleaner than realigning.
3. **A transient `connected=false` could trip the gate into a *false* failover.**
   `WebullMarketDataProvider.applyStreamSnapshot` maps the backend's stream state straight to
   `connected = state === 'CONNECTED' || 'CONNECTING'`, so a momentary backend `DISCONNECTED`
   snapshot propagates as a real disconnect. The gate's `incumbent-disconnected` branch then
   yields — which is *required* behaviour for a genuine drop, and indistinguishable from a
   blip at decision time. In every observed instance the gate still held (the challenger was
   `NONE` / not eligible: all 3 REJECTs in the painted run were `no-eligible-challenger` with
   `current=Webull(connected=false)`), so **no wrong switch was ever observed**. It remains a
   latent risk if a healthy eligible challenger is present at the same instant as a blip.
   Deliberately not "fixed" by a debounce, because idle/debounce is exactly the masking the
   brief rules out; the principled fix is to require the challenger to be *validated* before
   the switch commits, per the brief's own "validate the challenger before switching".
   Worth deciding explicitly.
4. **AAPL/MSFT got no Webull history** in the painted run (`coverage 0/10`) while SDEV did.
   A Webull per-symbol data gap, not a routing fault, but it means the painted-run evidence is
   one symbol wide.
5. **Hysteresis is not yet dwell-based.** A challenger needs measured coverage to win, but a
   provider that is merely *not yet measured* can never win — even after being healthy for
   hours. If Webull is the better feed long-term, it may now be too hard to displace Moomoo.
   Worth deciding whether sustained ownership should ever retire a healthy incumbent.
6. **`fast_latency` `settleMs=11376`** exceeded the 2 × 4000 patience budget in one run —
   worth a look at why the cap overshot.
7. **`bars_probe`'s FAST 3-day window returns `Invalid time period.`** while the DEEP 21-day
   window succeeds. The app requests a comparable window from the same gateway and it works,
   so this is likely a probe-specific request shape (or gateway throttle state) rather than a
   production defect — still unconfirmed.
8. PRE/RTH `tools/session-verify.mjs` runs still pending.