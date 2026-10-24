# Dizer Strategy / Domain Specification — Key-Level Permissions

Status: **architecture and domain model only.** No setup detection rule and no execution
behaviour was invented for this document. Where a rule is not specified, this document says
so rather than filling the gap.

Scope of this revision:

1. A key level carries **two independent permission dimensions**, not one.
2. **Short availability** is recorded as an explicitly unresolved product decision.
3. The **Hammer rejection window** is restated in the specification.

---

## 1. The pipeline

```
Ticker
  → Key Level
    → Armed
      → Direction Permission
        → Setup Permission
          → Setup Detection
            → Entry Qualification
              → Position Management
```

Read the pipeline as a sequence of **filters that each can refuse**. A level that is armed
but not detected, detected but not qualified, or qualified but not permitted a direction,
stops at that step and produces no position. No step is skipped by another: a level must pass
all of them.

| Step | Question | Owner | Canonical field |
|---|---|---|---|
| Ticker | Is this symbol tracked? | `TickerUniverseStore` | `TickerEntry.monitored` |
| Key Level | Does this price exist on this symbol? | `KeyLevelStore` | `KeyLevel.price` |
| Armed | Is this specific price permitted to be evaluated at all? | `KeyLevelStore` | `KeyLevel.armed` |
| Direction Permission | May a position go this way? | `keyLevels.ts` | `KeyLevel.direction` |
| Setup Permission | May this pattern be detected here? | `keyLevelSetupPermission.ts` | `KeyLevel.setupPermission` |
| Setup Detection | Does the pattern's own structure occur? | `paper/setups.ts` | detector per setup |
| Entry Qualification | Is the tradeable condition met — confirmation, size, time? | `paper/engine.ts` | `SetupSignal` |
| Position Management | Stops, adds, targets, flatten. | `paper/engine.ts`, `paper/stops.ts` | lots + stop legs |

**A ticker is never armed.** Arming is a property of a level. The deprecated ticker-level
`TickerEntry.armed` is legacy data and is not on this pipeline; see
`ARMING_CONFLICT_NOTE` in `src/universe/keyLevels.ts`.

---

## 2. The two permission dimensions

### 2.1 Direction permission

`KeyLevel.direction` — `LONG` | `SHORT` | `BOTH`. Default `BOTH`.

- `BOTH` means both directions may be **evaluated**. It does not mean both are entered, and it
  says nothing about which setups may run.
- Owner and predicate: `permitsDirection(level, side)` in `src/universe/keyLevels.ts`.
- An absent value permits everything. A value that was never recorded must not be read as a
  restriction.

### 2.2 Setup permission

`KeyLevel.setupPermission` — a **set** of setup ids. Default: every registered setup.

Supported values today: `HAMMER`, `VOLCANO`, `FLOOR_BREAK` (the registry is
`KEY_LEVEL_SETUP_IDS`).

- Owner and predicates: `src/universe/keyLevelSetupPermission.ts`
  (`permitsSetup`, `permittedSetups`, `normalizeSetupPermission`).
- An absent value permits everything. An **empty** value permits nothing, and the two are
  deliberately distinct: absent means "nothing was withheld", empty means "nothing is
  enabled".

### 2.3 Why a set, and not a `HAMMER | VOLCANO | BOTH` enum

The product framing is three values. It is stored as a set so that a future setup is a
registry entry rather than a domain redesign:

- `['HAMMER']` → the UI shows "HAMMER only"
- `['HAMMER', 'VOLCANO']` → the UI shows "BOTH"
- `[]` → "NONE" — a real, fourth state

`BOTH` is a **presentation alias**, never a stored value. Storing it would make the stored
value depend on the registry at the moment of writing rather than on the permission itself.
`selectionToSetupPermission('BOTH')` expands it against a snapshot of the current registry;
`setupPermissionSelection(permission)` maps back, returning `null` when a two-option selector
cannot represent the value (an empty permission, or a partial multi-selection). A surface
receiving `null` must offer a multi-select rather than rounding the grant up to `BOTH` or
down to one setup — either would change what the user granted.

**Upgrade consequence, chosen deliberately:** because a permission is a set of concrete ids,
a level holding `['HAMMER', 'VOLCANO']` does **not** silently gain a setup registered later.
A new setup must be granted explicitly. The failure direction matters: silently widening
what a user's armed level may do is worse than requiring one more click, and it matches the
rule the direction dimension already follows.

---

## 3. The independence rule

> Direction permission and setup permission are independent.
> **Do not infer setup permission from direction. Do not infer direction from setup.**

Neither field is derived from the other, in the domain model, in the store, or in detection.
Mechanically:

- `permitsDirection` reads `direction` and never reads `setupPermission`.
- `permitsSetup` reads `setupPermission` and never reads `direction`.
- There is deliberately **no** combined "may I trade this?" helper, because one would have to
  invent a precedence between the two.
- `setKeyLevelDirection` and `setKeyLevelSetupPermission` each write exactly one field, and
  neither is a default for the other.

A setup produces a **candidate direction** from its own semantics (a breakout above a level
is a long pattern; a rejection at a level is a short pattern). That candidate is then gated
by the direction permission. Those are two separate steps and both are required — the setup
permission says *whether the pattern may be detected*, never *which way it may trade*.

### 3.1 The specified levels

| Level | Direction | Setup | Hammer may qualify | Volcano may qualify |
|---|---|---|---|---|
| **A** | `SHORT` | `HAMMER` | yes | **no** |
| **B** | `LONG` | `VOLCANO` | **no** | yes |
| **C** | `SHORT` | `HAMMER` + `VOLCANO` | yes | permitted, then gated on direction |
| **D** | `BOTH` | `HAMMER` | yes, in either permitted direction | **no** |

Level C is worth stating precisely, because it is where the two dimensions visibly disagree.
The Volcano **is permitted** there, so it is detected — and then the direction permission
refuses it, because the Volcano is a long pattern and the level permits only `SHORT`. A
design that inferred either field from the other could not produce that outcome: it would
have had to drop the Volcano from the permission or widen the direction to `LONG`. Dizer does
neither. The same setup permission with `BOTH` directions lets the Volcano qualify, and the
only difference between the two cases is the direction permission.

### 3.2 Contradictory combinations are preserved

A level may hold a combination that can never trade — `LONG` with `HAMMER` only, where the
Hammer is a short pattern. Dizer stores it as stated and lets the two independent checks
refuse independently. It does not "fix" the combination by guessing intent, and it does not
reject it as invalid: a user is allowed to configure a level for a setup whose direction is
not yet permitted, and the refusal is attributed to the dimension that actually refused it.

---

## 4. Enforcement

The setup permission is checked **before** the detector runs, not after a signal exists:

```
level armed and enabled?
  → is this setup permitted at this level?     ← SETUP_NOT_PERMITTED
    → run the detector                        ← the setup's own structure
      → is the direction permitted?           ← LEVEL_DIRECTION_PERMITS_LONG / _SHORT
        → confirmation, size, time?            ← the setup's own conditions
```

Checking after detection would mean a forbidden setup had already produced a signal, and a
signal nobody may act on is worse than no signal — in a log it is indistinguishable from a
real one. A permission refusal is recorded as a normal, auditable rejection carrying the
level id and its permission, so an armed level that permits nothing is visibly inert rather
than silently idle.

Arming still dominates everything below it: a disarmed or disabled level is inert regardless
of either permission.

---

## 5. Persistence

`KEY_LEVEL_STATE_VERSION` is **3** (2 → 3 for this dimension). Older payloads are upgraded,
never rejected, and never lose a drawn price:

| Field | Absent in an older payload | Becomes |
|---|---|---|
| `direction` | not recorded | `'BOTH'` |
| `setupPermission` | not recorded | every registered setup |
| `armed` | not recorded | `false` — an upgrade never arms anything |
| `monitoring` | not recorded | follows `armed` |
| `strategyRef` | not recorded | absent |

An unrecognised stored id is **dropped** from the set rather than invalidating the level: a
rename must not cost the user a price they drew. The opposite rule applies on **write** —
`setKeyLevelSetupPermission` refuses an unknown id with `INVALID_SETUP_PERMISSION` and applies
nothing, because a caller stating an intent must be told when part of it cannot be honoured
rather than left with an unseen partial state.

`strategyRef` remains a separate, opaque, unread reserved slot. It is deliberately **not**
how a setup is permitted; the typed `setupPermission` field is. Keeping them apart is what
prevents two sources of truth for the same question.

---

## 6. SHORT AVAILABILITY — explicitly unresolved

> **A setup would require SHORT execution, but no shares are available to short. What should
> Dizer do? The product behaviour is NOT LOCKED.**

**No answer is implemented.** The question is declared in
`src/universe/keyLevelOpenDecisions.ts` as `SHORT_AVAILABILITY_DECISION = 'UNDECIDED'`, and
no module branches on it. The candidate options are recorded there so the trade-offs stay
visible, not so one of them can be adopted by default:

| Option | Shape | Cost |
|---|---|---|
| `PREVENT_SHORT_ARMING` | refuse to arm a `SHORT`-permitted level that cannot be shorted | the store needs borrow availability to validate a level; a symbol that becomes shortable later needs a re-arm |
| `AUTO_DISABLE_SHORT` | arm normally, then silently narrow the effective direction to `LONG` | the level that runs is not the level the user armed; a setup stops qualifying for a reason invisible at the level |
| `MONITOR_ONLY_BLOCK_EXECUTION` | keep armed and detecting; refuse the entry with a stated reason | resources are spent detecting a level that can never trade, and arming has no observable effect |

The right answer may be a combination, a borrow check with a retry, or something not listed.
That is exactly why nothing is implemented: the option set is illustrative, not a menu.

A test enforces the absence of an implementation by scanning every source file outside the
declaring module for any reference to the decision, so the undecided question cannot be
answered by accident.

---

## 7. Hammer rejection window (restated)

> Hammer rejection/confirmation is **not** required to happen within one 2-minute candle.
> The rejection must occur within the **first three 2-minute candles** of the
> breakout/rejection sequence. The breakout candle counts as candle #1.
>
> ```
> 2m candle #1 = breakout candle
> 2m candle #2 = next candle
> 2m candle #3 = next candle
> ```
>
> The rejection may occur on candle #1, #2 or #3. If the required rejection has not occurred
> by the end of candle #3, the rejection window has **expired**.

Implemented in `src/paper/hammerWindow.ts` (`HAMMER_REJECTION_WINDOW_CANDLES = 3`), with the
rule enforced before detection by `detectHammer` in `src/paper/setups.ts`. The window is
counted in **2-minute candles**, aggregated from the 1-minute evaluation feed, and only
**complete** candles are built — a rejection is defined by a close, and a forming candle's
close can still move.

**Open, by design:** the specification above defines the **time window only**. The exact
price-action definition of "rejection" has not been specified by the product owner and is not
invented here. The current structural test (a candle whose high poked above the level and
whose close finished back below it) is the detection layer's placeholder for "rejected", and
is the thing to revisit when that definition is given.

---

## 8. What was deliberately not changed

- No new setup was defined, and no existing detection rule was altered. `FLOOR_BREAK` is
  named in the permission registry only so a level can be permitted it; naming it grants no
  detection behaviour.
- No `TickerEntry.armed` migration. The audit finding stands: the ticker-level flag is fully
  deprecated, written in four places and read only by its own sanitizer, with no UI reading
  it. `KeyLevel.armed` remains the single canonical arming permission.
- No UI was added. The ARM/DISARM control itself does not exist yet, so a setup-permission
  control would have nothing to sit next to. Until then every level carries the default —
  every setup permitted — which is exactly current behaviour.
- Nothing was wired to market data. `src/paper/` still has no per-bar or quote feed, so no
  level can be armed from the running app and no setup can fire.
- No broker, no external paper API, no real orders.
