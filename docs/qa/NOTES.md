# QA notes — Paper Party (Dizer) UI pass

## Pass 3 — header de-duplication (every panel, not just the charts)

Defect reported: the charts stacked **two** header rows, so each timeframe was printed
twice per chart and a second row was spent on plumbing (`NO SYMBOL`,
`DERIVED FROM 1M`). Same defect, unfixed, in the three lower panels.

**Rule now applied everywhere: the Dockview tab owns the panel NAME, the pane header
owns the DATA FACTS, and nothing is printed twice.**

| Panel | Where the name lives | What the pane header now carries |
|---|---|---|
| 3 charts | tab (`AAPL · 1 MIN`) + badge + feed pill | nothing — the pane is pure plot |
| LEVEL 2 | tab (`LEVEL 2`) | chip, supplier, snapshot age, feed pill |
| T&S | tab (`T&S`) | chip, supplier, buffer count, pace, feed pill |
| RADAR | tab (`RADAR`) | `N WATCHED · N TRACKED · N ARMED` |

Live DOM assertions against the running app (2026-10-01, 09:00 ET, MSFT, market closed):

- `.panel-title-main` elements in the window: **0** (the legacy title element is gone
  from all three lower panels).
- `.chart-pane .chart-header` elements: **0** (chart panes are pure plot).
- `NO SYMBOL` inside any chart pane: **0** (the plot body owns that state).
- Visible provenance strings (`DERIVED FROM 1M` / `DAY SNAPSHOT` /
  `EXTENDED WHEN SUPPLIED`): **none** — all three survive verbatim in tooltips.
- Every word in every chart tab row is unique within that row: **0 duplicates**
  (this is what caught `NO DATA NO DATA` — the empty-series badge repeating the feed
  pill's word; the pill now wins and the badge's explanation stays in the tooltip).
- Each panel name appears exactly **once** in the window. `T&S` also occurs in the top
  data-health strip and the bottom status bar, which are capability labels on global
  surfaces, not panel headers, and were deliberately left alone.
- MAXIMIZE controls present: **6**.

No-symbol state (`dizer.last-symbol.v1` removed, reloaded): chart rows read
`DAILY [SESSION AGG]`, `10 MIN [NO DATA]`, `1 MIN [NO DATA]` with the feed pill
suppressed (no symbol = no feed to judge); LEVEL 2 and T&S show a `NO SYMBOL` chip;
RADAR keeps its counts.

Also fixed while verifying: a restored layout persisted the old `WATCHLIST` tab title,
and with the pane title gone nothing would have corrected it. `handleReady` now
re-asserts the canonical title for every panel after `fromJSON`, so a layout saved
under an older name cannot leave a stale label.

| File | What it shows |
|---|---|
| `docs/qa/pass3/all-six-headers-full.png` | Whole dock — all six headers, one row each |
| `docs/qa/pass3/chart-headers-magnified.png` | The three chart tab headers at 4x |
| `docs/qa/pass3/lower-panels-headers-magnified.png` | LEVEL 2 / T&S / RADAR tabs + fact rows at 4x |

---

Verified against the **real Tauri desktop app**, driven through the WebView2 CDP
endpoint (`--remote-debugging-port=9222`), not a browser approximation. The React
tree, Dockview instance, CSS and app state under test are the shipping ones.

- App: `paper-party` (Tauri dev, WebView2) loading `http://localhost:1420/`
- Time of run: 2026-09-30, **11:20–11:35 ET**, Wednesday — **regular trading hours**
- Launcher: `Paper Party Launcher\Launch-PaperParty.ps1` (reused the existing Vite
  server; OpenD reported only, PIDs 22392/31868 untouched)

## Screenshots

| File | What it shows |
|---|---|
| `docs/qa/after-workspace.png` | Shipping state — no current-price line, permanent charts, session chip, watchlist states |
| `docs/qa/before-price-line-recreated.png` | Same real chart with the removed dashed current-price line + price label re-drawn **as a temporary DOM overlay**, captured on live market data and then removed |

The "before" image is a re-creation, not a revert. Shipping code was never rolled
back and git state was never touched; the overlay was painted over the live chart,
screenshotted, and deleted. It is labelled as a re-creation deliberately.

## Permanent charts

| Check | Result |
|---|---|
| Close affordances inside the three chart tabs | **0** (vs. `.dv-default-tab-action` present on closable tabs) |
| Chart tab context menu | `["Maximize", "Float"]` — no `close` / `closeAll` / `closeOthers` |
| Closable panel context menu | `["Maximize","Float","Close Others","Close All","Close"]` — unchanged |
| All six panels present after every mutation tested | yes, charts exactly once, no duplicates |
| Reset Layout from a maximized state | maximized state cleared, canonical 1 : 1.3 : 1.7 chart ratio restored (249 / 324 / 423 px) |

Dockview 8.3.1 has no `closable: false`, so the guarantee is layered: (1) the chart
tab renders no close button, (2) the context menu omits every close entry, (3)
`onDidRemovePanel` re-adds a chart removed by any other route, anchored to a
surviving sibling by `permanentChartInsertion`. Layer 3 is the actual guarantee;
1 and 2 exist so no control silently does nothing. Also verified: each chart is its
own Dockview group, so dockview's group-scoped `closeAll` / `closeOthers` cannot
reach them, and this build does not close on middle-click.

## Pre-market

**Not demonstrated with live pre-market candles, because the feed is supplying
none.** Reported rather than papered over.

Observed in the app at 11:20 ET, symbol AAPL:

- `1 MINUTE` — capability pill `DELAYED` ("Delayed streamingBars via Moomoo/OpenD").
  The series held **2 bars**, `11:20` and `11:21` ET — i.e. only bars that arrived
  *after* subscription.
- `10 MINUTE` — `LIVE`, series held **0 bars**.
- The app's own instrumentation: `complete(PRE/RTH/ATH)=0/0/0`.

Cause: the 1-minute and 10-minute charts are fed by a **live-forward streaming
subscription**, which structurally cannot contain bars from earlier in the day. The
pre-market (04:00–09:30 ET) can only come from a historical backfill, and that
capability is not currently delivering: `historicalBars` is routed to Webull
("awaiting the first genuine data delivery") and Moomoo's historical fetch was
already known-degraded (`rpc_timeout` proto=3006). Supplying pre-market bars is a
market-data concern in `src/market-data/**`, which is owned by another agent and was
not modified here.

What *was* fixed, and is proven by test rather than by the current feed:

- The default viewport is pinned to the newest bar, so the only question that
  matters is whether it reaches back to 04:00 ET of the current day. The 1-minute
  chart previously allocated **exactly** 960 slots — one 04:00–20:00 session, zero
  slack — so a handful of stray bars or a bar-duration mismatch could clip the
  pre-market open off the left edge. It now allocates 1200, and the 10-minute chart
  192 (vs. 96 needed).
- The viewport arithmetic was extracted out of the 1000-line component into pure,
  unit-tested functions in `src/components/charts/chartMath.ts`.
- `chartMath.test.ts` proves the guarantee for six session states (04:30, 09:00, the
  open, midday, the close, 19:30), for both timeframes, with stray trailing bars,
  and across a multi-day buffer.
- Each chart header now carries an honest, data-derived badge: `PRE <n>` counting
  the **real** pre-market bars loaded for the newest ET day, `NO PRE DATA` when the
  feed supplied none, `SESSION AGG` on DAILY. It counts what is present and never
  synthesizes, gaps or estimates a bar — an empty pre-market is stated, not drawn.

## Chart empty / error states

Observed live, and a real defect: when the market-data layer broke mid-session the
panes showed a bare `UNAVAILABLE` / `NO DATA` with no reason, so a provider that
had *thrown* looked identical to one that simply had nothing to send.

Fixed with `src/components/charts/chartEmptyState.ts` — a pure, unit-tested decision
function distinguishing `ERROR` (quoting the provider's own message verbatim),
`UNAVAILABLE` (no supplier), `STALE`, `NO DATA` (a genuine empty) and `LOADING…`
(now naming who is being waited on). It never invents a reason: with no message the
detail is `null` rather than a guess. Confirmed live: the DAILY pane now reads
`LOADING… / Waiting for Webull…`.

## Watchlist & Strategies

| Behaviour | Result |
|---|---|
| Add symbol | `TRACKED` (watchlisted + tracked by default) |
| Three distinct states | AAPL `ARMED`, MSFT `TRACKED`, NVDA `WATCHED` |
| Header counts | `3 WATCHED · 2 TRACKED · 1 ARMED` |
| Untrack | falls back to `WATCHED`, ARM control auto-disabled (safety dependency enforced) |
| Arm | requires tracked; `ARMED` shown |
| Selecting a row | **display only** — no state changed, counts unchanged |
| Duplicate add | `ALREADY ON THE WATCHLIST`, row count unchanged |
| Invalid symbol | `INVALID SYMBOL (A-Z, 0-9, . or -; 1-10 chars)`, row count unchanged |
| Keyboard (Enter / Space) on a row | selects; does **not** toggle track or arm |
| Persistence across reload | all three states and counts restored |

## Workspace

| Check | Result |
|---|---|
| Layout persistence | maximize applied → full page reload → maximized geometry restored (chart-1m 996×640, others collapsed) |
| Saved layout is untrusted input | `sanitizeLayout` requires `grid` + `panels`, drops unknown panel ids, rejects any layout missing a permanent chart, discards `popoutGroups`; all failures fall back to the default |
| Storage failure | never fatal — throws on read/write/remove and with no storage at all all return `null` / no-op |
| Reset Layout | present, clears the maximized state, restores default geometry, no duplicate panels |
| Session indicator | `RTH`, phase `REGULAR`, tooltip "Regular trading hours · close 16:00 ET" |
| Symbol sync | all three charts showed the same symbol (`AAPL`, then `MSFT`) |

## Typecheck & tests

```
tsc --noEmit : 0 errors in this pass's scope
tests        : 521 passed / 522 total, 37 of 38 files green
```

The single failure is **not** from this pass: `AlpacaMarketDataProvider.test.ts`
expects a trade without `feed`, and the concurrently-running agent's Alpaca refactor
now adds `feed: "IEX"`. Their `src/market-data/**` work is mid-refactor and also
has 7 outstanding `tsc` errors of its own. Those files were not modified here.

---

# Pass 4 — INTERFACE CLEANUP + TRADING READABILITY (subtractive)

Date: 2026-10-01. Scope: `src/components/**`, `src/hooks/**`, `src/universe/**`,
`src/styles/**`. **No file under `src/market-data/**` or `src/strategy/**` was touched**,
no provider/routing/normalization behaviour was changed, OpenD was never touched, and
nothing was committed or pushed.

## How this pass was verified

The Tauri app was already running (started by the concurrent agent, PID 18372) and its
WebView2 exposes **no** CDP port, so it could not be attached to. The same frontend that
the app loads — the Vite dev server on `http://localhost:1420/` — was therefore opened in
a real Chromium and driven there. Every layout/header/overlay claim below is a DOM
assertion against that real render; the screenshots are of that render.

What that means: **all chrome, layout, overlay and interaction claims are live-verified**;
**market-data-backed visuals are not**, because a plain browser has no Tauri IPC (the
providers honestly report `backend unreachable`). See "Not verified" at the end.

## Redundancy removed (verified in the live DOM)

| Check | Result |
|---|---|
| Panel names printed twice | 0 `.panel-title-main` in the whole dock |
| Chart identity printed twice | 0 `.chart-header` inside any chart pane |
| Symbol chips inside L2 / T&S | 0 `.sym-chip` anywhere in the six panels |
| Symbol chip in the chart-tools row | removed (row is now `KEY LEVELS  0  H-LINE  RESET LAYOUT`) |
| Permanent instructional text | chart-tools hint and the RADAR legend removed |
| `SESSION AGG` / `PRE n` / `DERIVED FROM 1M` / `DAY SNAPSHOT` | 0 visible; all four still present in the tab tooltip |
| `LIVE` / `CONNECTED` / `NO DATA` in a chart header | 0 visible; replaced by one quiet dot |
| `NO DATA` badge in an L2/T&S header | removed; the honest body state carries it |
| Footer capability chips (L1 L2 T&S BARS) | 0 `.sys-footer-caps` |
| Close (X) affordance on any of the six panels | 0 `.dv-default-tab-action`, 0 `aria-label^="Close "` |
| RADAR symbol input | 0 `.mon-add-input` / `.mon-add-row` / `<input>` in the panel |
| Numeric VWAP badge | 0 `.chart-indicator-readout.vwap` |

## Chart headers

`AAPL · 10 MIN  ●` — identity plus a quiet feed dot. Healthy (`LIVE`, or connected and
awaiting first delivery) prints **no word at all**; `STALE` / `DELAYED` / `ERROR` /
`UNAVAILABLE` print the word, because those change a decision. The full supply sentence and
every provenance fact are in the tab tooltip, so nothing was lost by going quiet.

Verified tones: healthy ⇒ `data-tone="ok"`, no label; error ⇒ word shown. The dot is
suppressed entirely with no symbol selected (there is no feed to judge).

## Permanent six-panel cockpit

`DIZER_PANEL_IDS` and `PERMANENT_PANEL_IDS` are now the same set. Three layers:
`CoreTab`/`ChartTab` draw no close control, `getTabContextMenuItems` returns only
`maximize` + `float` for every panel, and `onDidRemovePanel` re-adds any of the six.
RESET LAYOUT remains the recovery path.

**Real defect found and fixed here:** a layout saved before the core tab existed restored
Dockview's DEFAULT tab on LEVEL 2 / T&S / RADAR — which draws a close button
(`aria-label="Close LEVEL 2"`). The tab renderer is now forced from our own identity table
on every restore (`layoutPersistence.sanitizeLayout`), so a stale layout can never
resurrect a stale renderer. Regression test added.

## DATA overlay

| Check | Result |
|---|---|
| Opening DATA resizes the workspace | **No.** `.dvp-dock` 1292×973 @ top 58, chart group 323×603, footer @ 1033 — byte-identical before and after |
| Drawer positioning | `position: absolute`, `top: 30px` (exactly below the 30px ticker bar) |
| Duplicate title | inner `DATA SOURCES` title removed; the drawer head owns it |
| Providers listed | Moomoo/OpenD, Alpaca, Webull — verbatim from the snapshot |
| Capability matrix by default | **hidden**: 0 `.ds-cap` visible, 0 `.ds-provider-detail` |
| `ADVANCED` disclosure | 3 toggles; expanding shows L1 / T&S / L2 / BARS + ages per provider |
| Provider errors | surface immediately (collapsed), not hidden behind `ADVANCED` |
| Routing controls | 4 selects present and populated; L2 correctly offers only Moomoo/OpenD (others do not declare depth) |
| Reconnect / retry | `RECONNECT ALL DATA` + one `[RETRY]` per provider, both functional |

## Level 2 / Time & Sales

| Check | Result |
|---|---|
| L2 bid/ask visual classification | every level cell is `l2-price bid-side` / `ask-side` (3 + 3 in a 3-level book) |
| L2 inside market emphasis | first row only (`l2-row best`, one occurrence), `l2-price-best` ×2 (best bid + best ask) |
| L2 large-size emphasis | width (fraction of the visible max) **and** depth (fill alpha 0.09 → 0.20 → 0.34) + a hairline outline on the dominant size |
| L2 intent vocabulary | none — no `support` / `resistance` / `wall` / `buyer` / `seller` anywhere |
| T&S column priority | header order is exactly `PRICE, SIZE, AT, TIME, EX`; each row renders the same order |
| T&S large prints | `tns-size-tier1/2/3` by weight + tint; the `LARGE` / `XL` / `BLOCK` **words are gone from the row** and remain in the row tooltip |
| T&S side classification | `AT_ASK` green / `AT_BID` red / `BETWEEN` neutral / indeterminate `--` — unchanged |
| Empty headers | the 22px header row is not rendered at all when there is no symbol |
| MID / SPREAD | preserved at the bottom, derived only from real two-sided depth |

## RADAR — `+ ADD`, today only

| Check | Result |
|---|---|
| Header contents | `+ ADD` only (no counts, no name, no legend) |
| `+ ADD` with no symbol | disabled |
| `+ ADD` on an existing radar symbol | disabled (`addDisabledNow: true` after adding NVDA) |
| `+ ADD` tracks, never arms | added MSFT / AAPL / NVDA ⇒ `monitored: true, armed: false` |
| Duplicate add | impossible: one row per symbol |
| Untrack keeps radar membership | untracking MSFT ⇒ `WATCHED`, `ARM` disabled, symbol still on today's radar |
| Radar storage key | `{"version":1,"tradingDate":"2026-10-01","symbols":["MSFT","AAPL","NVDA"]}` |
| Universe storage key | **untouched by the radar** — still holds `armed` + `keyLevels` per entry |
| Trading date | `2026-10-01` = the America/New_York calendar date (local date is also 10-01, so the boundary is proven by unit test, not by this render) |
| Day range | honest `—` + `NO QUOTE` with no providers; the `LOD` / `HOD` words are gone from the row, exact low/high/last remain in the tooltip |
| Header readability | column gap raised 4px → 10px, because right-aligned `LAST` and left-aligned `DAY RANGE` read as one string (`LAST DAY RANGE`) at 4px |

## Footer

`CLOSED | OPENS IN 8:58:24 | ● NO DATA` … `00:31:35 ET`

Session, countdown and one overall DATA health cell on the left; the live ET clock
right-aligned. No capability indicators. The per-capability breakdown
(`L1: LIVE · L2: UNAVAILABLE · T&S: DELAYED · BARS: LIVE`) is still in the DATA tooltip.

## Typecheck & tests

```
tsc --noEmit   : 0 errors
tests (scoped) : 437 passed / 437  (src/components src/universe src/hooks)
tests (full)   : 761 passed / 764 total, 3 skipped, 0 failed
```

No failure belongs to this pass. The concurrent agent's market-data work compiles and
passes alongside it.

## Not verified live (and why)

- **Populated L2 blocks, populated T&S prints, populated day-range bars, VWAP/ATR on a
  real chart.** A plain browser has no Tauri IPC, so every provider honestly reports
  `backend unreachable`. These presentations are covered by unit tests against real
  normalized objects (`L2AndTape.test.ts`, `printMetrics.test.ts`, `radarRange.test.ts`,
  `restingDepth.test.ts`, `chartIndicatorReadouts.test.ts`), **not** by a live feed.
- **The ET/DST midnight rollover end-to-end.** The store was verified to read and write
  the correct ET date key and to expire on a date change
  (`radarDay.test.ts`, incl. a 23:59 → 00:00 ET boundary and a spring-forward date), but
  no wall-clock test was run overnight.
- **Maximize / resize.** The MAXIMIZE controls are present (6 group headers) and their
  handlers are untouched, but no drag or maximize was performed in this pass.
- **Runtime console errors.** Not inspected.

## Screenshots

| File | What it shows |
|---|---|
| `pass4/01-workspace-clean.png` | no symbol selected — bare `DAILY` / `10 MIN` / `1 MIN`, collapsed L2/T&S headers, `NO SYMBOL` states |
| `pass4/02-data-overlay-does-not-move-charts.png` | DATA overlay open: dock and chart geometry identical to #1 |
| `pass4/03-workspace-msft-selected.png` | `MSFT · …` + quiet dot, RADAR with three rows |
| `pass4/04-data-overlay-msft.png` | DATA overlay with the real provider error messages |

---

# Pass 5 — RADAR + ARMED KEY-LEVEL FOUNDATION

Date: 2026-10-01. Scope: `src/universe/keyLevels.ts`,
`src/universe/keyLevelProximity.ts` (new),
`src/components/panels/RadarPanel.tsx`,
`src/components/panels/RadarProximityGallery.tsx` (new),
`src/components/workspace/dockview/{WorkspacePanelContext,panels}`,
`src/components/workspace/{DizerWorkspace,TradingWorkspace}.tsx`,
`src/styles/polish.css`. **No file under `src/market-data/**`, `src/strategy/**` or
`src-tauri/**` was opened or changed**; no provider, routing or subscription behaviour was
touched; nothing was committed, stashed, reset or pushed.

## How this pass was verified

The Tauri WebView2 exposes no CDP port, so the same frontend the app loads (Vite on
`http://localhost:1420/`) was driven in a real browser. Every claim below is a DOM
assertion against a real render, plus computed-style reads. Screenshots are of that render.

**Consequence to be honest about:** a browser has no Tauri IPC, so no provider supplies a
quote. Every LIVE row therefore renders its honest "no current price" cell, and the five
proximity bands cannot be evidenced from live data. That is exactly why the deterministic
fixture gallery exists — and it renders the PRODUCTION cell with the PRODUCTION CSS, not a
copy.

## Domain model

| Check | Result |
|---|---|
| Levels per symbol | many, each with its own stable `id` (3 levels on MSFT ⇒ 3 distinct ids) |
| Direction permission | `LONG` / `SHORT` / `BOTH`, stored per LEVEL (`KEY_LEVEL_DIRECTIONS`) |
| Default direction | `BOTH` — a default must never narrow what the user may allow |
| Armed | per LEVEL, defaults `false`; a level drawn on a chart is never born armed |
| Monitoring | per LEVEL, stored, invariant `monitoring => armed`, maintained by arming |
| Monitoring is not chart state | survives a store reload; unmounting/changing a chart cannot reach it |
| Strategy reference | `strategyRef?: string`, reserved slot, nothing reads it, validated ≤ 64 chars |
| New level defaults | `{armed:false, monitoring:false, direction:'BOTH'}` |
| Lifecycle | declared as TYPES ONLY; `PROXIMITY_DERIVABLE_PHASES` is a compile-time whitelist |

## Migration (non-destructive)

| Check | Result |
|---|---|
| v1 payload → v2 | level survives with price, label and id INTACT; `armed:false`, `direction:'BOTH'`, no strategy ref |
| An upgrade never silently arms | asserted |
| Unknown stored direction | coerced to `BOTH`, level kept (never discarded) |
| Hand-edited `monitoring:true, armed:false` | re-derived to `monitoring:false`, invariant holds |
| Storage key | unchanged — `dizer.key-levels.v1`; existing levels are upgraded in place |

## Radar membership vs persistent arm configuration

| Check | Result |
|---|---|
| Symbol on radar, no level | allowed; `getArmedLevels` is empty |
| Armed level, not on radar | allowed; radar membership is unaffected |
| Radar daily reset to a new ET date | radar → `[]`, and **both armed levels keep `armed`, `monitoring` and `direction`** |
| Removing a symbol from the radar | does NOT disarm its level |
| Live confirmation | `dizer.radar-day.v1 = {"tradingDate":"2026-10-01","symbols":["MSFT","AAPL"]}` while `dizer.key-levels.v1` held no levels for either |

## Proximity maths (pure, non-React)

| Check | Result |
|---|---|
| Absolute distance | `|current − level|`, e.g. 514.38 vs 510.00 ⇒ 4.38 |
| Percentage distance | `absolute / level × 100` ⇒ 0.8588 % |
| ATR distance | `absolute / ATR` ⇒ 1.20 ATR at ATR 3.65 |
| ATR missing / 0 / −1 / NaN / Infinity | `distanceInATR` is **null**, `basis:'PERCENT'`, `atrMissing:true`; the percentage read is still real |
| Price missing / 0 / negative / NaN | status `NO_PRICE`, all distances null, reason printed |
| Exact price == level | `absolute 0`, band `AT_LEVEL`, and still `distanceInATR: null` when no ATR |
| Level above and below price | symmetric distance; direction is carried by the level price, never by distance |
| Thresholds | `DEFAULT_ATR_PROXIMITY_THRESHOLDS` `{0.05, 0.25, 0.75, 1.5}`; `DEFAULT_PERCENT_PROXIMITY_THRESHOLDS` `{0.0005, 0.0025, 0.0075, 0.015}`; caller-overridable |
| `nearestArmedLevel` | closest by ABSOLUTE PRICE DISTANCE; all other armed levels returned in `all`, none discarded |
| Tie-break | lower level `id` — a stable sort key, explicitly NOT a trading preference |
| Unarmed / disabled levels | excluded from the nearest pick |
| Multi-symbol | `radarProximityMap` measures N symbols in one pass, none needing to be displayed |
| Changing the displayed symbol | level read for every other symbol is byte-identical before/after; store snapshot unchanged |

## UI presentation (live DOM)

Six-column grid `minmax(46px,1fr) 48px minmax(88px,1.3fr) 52px 44px auto`, `gap 10px`,
`min-width 356px`. Exactly one `LEVEL` header.

| Row | dir | band | dot | computed |
|---|---|---|---|---|
| AAPL | BOTH | FAR | 4px | `rgb(94,101,125)` @ 0.50, no ring |
| MSFT | BOTH | APPROACHING | 5px | `rgb(245,158,11)` @ 0.60, no ring |
| TQQQ | LONG | NEAR | 6px | `rgb(245,158,11)` @ 0.85, no ring, count `2` |
| NVDA | SHORT | VERY_NEAR | 8px | `rgb(245,158,11)` @ 1.00, amber halo |
| XYZ | LONG | AT_LEVEL | 9px | `rgb(245,158,11)` @ 1.00, white + amber ring |
| AMD | BOTH | FAR | 4px | percentage basis (no ATR) |
| TSLA | NO LEVEL | — | 5px | transparent + dashed outline |

- Closeness is monotonic in **both** size and opacity, so the ladder survives a greyscale
  screenshot and does not rely on colour alone.
- The row prints only the permission and the dot. Level price, absolute distance,
  percentage, ATR multiple and every other armed level are in the tooltip, printed only
  when genuinely available.
- `NO LEVEL` uses an outlined dot, not a filled grey one — "far away" is a real
  measurement and must not be faked by an unavailable one.
- No animation, no row flash, no gauge. Test asserts no `SETUP` / `IN TRADE` /
  `IN_POSITION` / `ENTRY` / `MANAGING` / `EXITED` string anywhere.

## Performance / scale

The whole table's proximity is ONE memoized `radarProximityMap` pass over the level store
plus the quote map — O(levels) per tick, not per row. It does not read `selectedSymbol`,
and `radarAtrBySymbol` is its own `useMemo`, so an indicator tick does not re-render the
panels. `nearestArmedLevel` allocates only its result and sorts a small array.

## Honest limitation found

A reliable ATR exists today only for the DISPLAYED symbol (the `IndicatorStore` is
symbol-scoped). Rather than fabricate one per symbol, the ATR is published as a
one-entry MAP (`radarAtrBySymbol`); every other armed level degrades to a percentage
measure and reports `basis:'PERCENT'`. This is data availability, not coupling: an armed
level is monitored with or without an ATR, and a symbol whose ATR becomes known later
starts reporting one with no other change. Computing ATR for off-screen symbols would
require bars for symbols that are not subscribed — that is a market-data decision and was
deliberately not taken.

## Typecheck & tests

```
tsc --noEmit   : 0 errors
src/universe   : 117 passed / 117
src/components : 488 passed / 488  (29 files)
full suite     : 836 passed / 839 total, 3 skipped, 0 failed
```

New files: `__tests__/keyLevelArming.test.ts` (domain, multi-symbol, migration), `__tests__/keyLevelProximity.test.ts` (math), `__tests__/RadarProximityGallery.test.ts` (fixtures).

## Screenshots

| File | What it shows |
|---|---|
| `pass5/01-proximity-fixture-gallery.png` | `?radar-fixtures=1` — all five bands, a two-armed-level symbol, the no-ATR fallback and the no-level cell, using the production cell and CSS |
| `pass5/02-live-radar-level-column.png` | the LIVE radar table with the new LEVEL column and its honest "no current price" wording |

## Deliberately NOT done

No Hammer, Volcano or Floor Break. No detection, no entry, no exit, no add, no stop, no
order of any kind. No setup/position state, and nothing in the codebase can emit one. No
strategy criteria of any kind — the presentation thresholds are UI-only and a strategy
must not depend on them. No provider change to obtain ATR, per-symbol or otherwise.

---

# PASS 6 - CANONICAL TERMINOLOGY: TICKER TRACKING vs KEY-LEVEL ARMING

An architecture correction, not a feature. The two state vocabularies were separated and
the legacy ticker-level `ARMED` flag was deprecated without being destroyed.

## The rule

    TICKER    = TRACKED / NOT TRACKED
    KEY LEVEL = ARMED / DISARMED

There is no independent ticker-level meaning of ARMED.

## What changed

| Before | After |
|---|---|
| `DisplayState = 'ARMED' \| 'TRACKED' \| 'WATCHED'`, derived from `entry.armed` then `entry.monitored` | `DisplayState = 'TRACKED' \| 'NOT TRACKED'`, derived from `entry.monitored` and nothing else |
| `ARM` checkbox per row, writing `TickerEntry.armed` | removed; `TRK` is the only ticker control |
| `LEVEL` column showed direction + dot only | `LEVEL` column shows the key-level arming summary (`NO LEVELS` / `NONE ARMED` / `N ARMED`) above direction + dot, in two lines |
| header `TRACK / ARM` | header `TRACK` |
| `ARMING_CONFLICT_NOTE` said the two models were "independent" | says `KeyLevel.armed` is canonical and `TickerEntry.armed` is deprecated legacy data |

New pure helper `summarizeKeyLevels(levels)` in `src/universe/keyLevels.ts` is the ONLY
sanctioned way a surface may describe a ticker's arming. It takes only
`Pick<KeyLevel, 'armed'|'enabled'> & { monitoring?: boolean }`, so it structurally CANNOT
see a ticker flag.

`NO LEVELS` and `NONE ARMED` are deliberately distinct labels: "no levels exist" is a
different situation from "levels exist and the user chose not to arm them", and
collapsing them would hide the user's own decision.

## Deprecated but PRESERVED (no destructive migration)

- `TickerEntry.armed` (`types.ts`) - `@deprecated`, with the contract stated on the field.
- `TickerUniverseStore.getArmedSymbols()` / `.setArmed()` - `@deprecated`. Both have no
  callers outside the store; kept so persisted payloads round-trip unchanged.
- The embedded M6 `KeyLevel` on `TickerEntry.keyLevels` - `@deprecated`, migration-only.
- `.mon-state-arm` / `.mon-cb-arm` in `terminal.css` - `@deprecated`, no markup, annotated
  so nobody reintroduces ticker-level ARMED styling.

Nothing new reads the flag: `grep entry.armed` across `src/components` returns doc comments
only.

## Live DOM verification (`http://localhost:1420/?radar-fixtures=1`)

```
grid columns      : 83.79px 46px 100.56px 64px 54px 24.98px
head labels       : SYMBOL | LAST | DAY RANGE | STATE | LEVEL | TRACK
distinct states   : ["TRACKED"]          (only canonical values; no ARMED, no WATCHED)
every "ARMED" word: ["1 ARMED", "2 ARMED", "NONE ARMED"]   (all level counts)
ARM checkbox      : 0       aria-label="TRACKED": 0 (fixture rows carry no controls)
text overflow     : none - scrollWidth <= clientWidth on every cell
NOT TRACKED       : 49.7px rendered in a 64px column  (fits, 14px spare)
NONE ARMED        : 46.9px rendered in a 54px column  (fits)
row height        : 29px with the two-line LEVEL cell (25px on the no-dot rows)
```

Proximity ladder unchanged and re-verified after the layout change:

```
FAR          4px  rgb(94,101,125)   @0.50
APPROACHING  5px  rgb(245,158,11)   @0.60
NEAR         6px  rgb(245,158,11)   @0.85
VERY_NEAR    8px  rgb(245,158,11)   @1.00
AT_LEVEL     9px  rgb(245,158,11)   @1.00
NONE         5px  transparent, dashed outline
```

Fixtures now 8 rows (was 7): `TSLA` changed from "no levels" to "level exists, not armed"
(`NONE ARMED`) and `META` added for the real "no levels at all" case (`NO LEVELS`), so the
distinction is visible in QA evidence rather than only in code.

Caveat unchanged: a browser has no Tauri IPC, so every provider honestly reports `backend
unreachable`. Live radar rows render the honest "no current price" cell. The fixture gallery
exists precisely because live data cannot evidence the five bands.

## Typecheck & tests

```
tsc --noEmit   : 0 errors
src/universe   : 151 passed / 151   (7 files)
src/components : 394 passed / 394   (24 files)
full suite     : 873 passed / 876 total, 3 skipped, 0 failed   (+37, all new)
```

New file: `src/universe/__tests__/tickerVsKeyLevelSeparation.test.ts` - 34 regression tests,
one describe block per numbered rule (1 deprecation, 2 no dependency, 3 no false
equivalence, 4 summary from levels, 5/7 canonical permission, 6 tracking = data, 8 no
arm-on-track, 9 no untrack-on-disarm, 10 legacy preserved). Rule 10 includes a real
pre-deprecation `dizer.ticker-universe.v1` payload loaded from JSON to prove the legacy flag
and its embedded levels survive untouched.

`RadarPanel.test.ts` had 8 tests asserting the OLD presentation (`ARMED`/`WATCHED`/the ARM
checkbox). Those were rewritten to the canonical vocabulary rather than deleted, and the
replacement suite adds the byte-identical-render proof that setting the legacy flag changes
nothing the row shows.

## Deliberately NOT done

No strategies and no execution. No Hammer, Volcano or Floor Break; no entry, exit, add,
stop or order. No removal or rewrite of `TickerEntry.armed` - that is a separate, explicit
later migration requiring the user's decision about the data it currently holds. No
automatic arming on track and no automatic untracking on disarm. No change to
`src/market-data/**`, whose `watchedSymbols` vocabulary is the subscription layer (i.e.
tracking) and a separate concern.