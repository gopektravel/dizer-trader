# BETA 0.1.8 — Native Performance, Compact Radar, Volume Trend & Settings

Every claim below is tied to a measurement, a test, or an explicitly named limitation. Native
feel is marked **UNVERIFIED (needs the installed app)** where it genuinely is.

---

## 1. THE PERFORMANCE BOTTLENECK FOUND

Beta 0.1.7 fixed the crosshair and coalesced drag commits, but the app still felt sluggish. The
real cause was **two compounding problems on the market-data → UI path**:

### 1.1 The 1-minute volume overlay rebuilt its ENTIRE O(n) pipeline on every tick

`buildVolume1mOverlay` ran `calculateVolumeConfirmation` + **two** `calculateRvol` passes + VMOM
+ VMOM V2 over the WHOLE retained series (up to 10,000 bars) on **every market-data event**.
Measured (Node, same machine):

| series size | overlay build (before) |
|---|---|
| 500 bars | **61.6 ms** |
| 2,000 bars | **164.6 ms** |
| 4,000 bars | **488.0 ms** |

Stage breakdown at 4,000 bars: classifier 21 ms, **RVOL 80 ms**, VMOM 21 ms, VMOM V2 26 ms —
and the overlay ran each of the classifier and RVOL **twice** (a projected pass).

### 1.2 The workspace re-rendered once per provider event

`useTradingWorkspaceData` called `setQuote` / `setTrades` / `setOneMinuteBars` / `setDepth`
**directly inside each manager callback**. On an active symbol that is dozens to hundreds of
React renders per second — the whole workspace (3 charts + Radar + L2 + T&S) each time.

### 1.3 What was fixed

1. **`etWall` is now memoised** (bounded). It was called ~2× per bar per module and
   `Intl.formatToParts` dominated the cost. RVOL dropped **80 ms → 8.8 ms** at 4,000 bars;
   VMOM 21 ms → 0.8 ms.
2. **The two redundant full passes were removed.** The projected classifier now classifies only
   the last `window + 1` bars (the verdict is provably identical), and the projected RVOL is
   *derived* from the actual point instead of re-running the series.
3. **A completed-bar BASE CACHE.** The classifier + RVOL + participation trend over the
   completed bars are computed once per new bar and reused across every tick of the forming
   minute; only the forming bar's suffix is recomputed.
4. **Market-data → React is coalesced into one `requestAnimationFrame` flush.** Handlers stash
   the newest value in a ref and schedule a single flush; React 18 batches the `setState` calls
   into ONE render. Not throttling, not smoothing — the flush runs on the very next frame with
   the LATEST value.

### 1.4 After

| series size | overlay build (after, cached) | improvement |
|---|---|---|
| 500 bars | **1.05 ms** | ~59× |
| 2,000 bars | **3.71 ms** | ~44× |
| 4,000 bars | **7.31 ms** | ~67× |

Plus the workspace now re-renders **at most once per frame** instead of once per event.

Regression guards: `overlayBench.bench.test.ts` (absolute budget + cache reuse),
`overlayCache.test.ts` (cached output is byte-identical to uncached),
`interactionPerformance.test.ts` (coalescing + cache wiring).

**What could NOT be measured:** pointer-to-visual latency, React commit counts and FPS in the
running Windows app. Those need the installed Tauri runtime. **UNVERIFIED.**

---

## 2. COMPACT MULTI-STOCK RADAR

One ticker = one compact horizontal row (~32-40 px). Columns:

`SYMBOL | LAST + tiny day range | LEVEL | SETUP | DIST | STATUS | TRACK`

- **LAST** shows the price with the day range as a **tiny 22 px inline marker** beside it —
  deliberately NOT a column, NOT bigger.
- **LEVEL** shows the nearest armed level's price, with a quiet `+N` when more are armed (all in
  the tooltip). Nothing is discarded.
- **SETUP** shows the setup the level permits (VOLCANO / HAMMER / FLOOR BRK), never a setup it
  does not permit.
- **DIST** shows the signed percentage from price to that level.
- **STATUS** is a **projection of real state** (`radarRowModel.ts`), in priority order:

  | status | source of truth |
  |---|---|
  | `POSITION` | an open paper position (engine snapshot) |
  | `DISARMED` | no armed key level |
  | `READY` | a qualified Hammer rejection exists (engine window) |
  | `AWAIT CONFIRM` | a Hammer rejection window is OPEN with no rejection yet (engine window) |
  | `NEAR LEVEL` | measured proximity band is AT_LEVEL / VERY_NEAR / NEAR |
  | `WAITING` | armed and measured, but far |
  | `ARMED` | armed but no usable price (the honest fallback) |

  It never invents a setup, a trade lifecycle or a signal; the whole vocabulary is the projected
  one. The deprecated ticker-level `armed` flag is still read by NOTHING.

Tests: `radarRowModel.test.ts` (17), updated `RadarPanel.test.ts`, `radarResponsive.test.ts`,
`PanelChrome.test.ts`.

---

## 3. PARTICIPATION TREND (replaces VMOM)

The old VMOM was a fast/slow EMA ratio that tracked the raw histogram bar-for-bar. It is
**replaced** by `participationTrend.ts`, which answers one question: *is overall participation
INCREASING, FLAT or DECREASING?*

**Method:**
1. Two adjacent windows of completed candles (default 12 and 12): the **median** of the recent
   window vs the **median** of the preceding window. Medians, so one 50× spike cannot move it.
2. **Time-of-day normalisation** when a baseline exists: the raw ratio is divided by the ratio
   the seasonal baseline itself expects, so a normal morning ramp reads FLAT while a genuine
   surge reads INCREASING. `normalized` records which was used; without a baseline the limitation
   is stated.
3. **EMA smoothing** so the line shows the broader direction, not window-boundary steps.
4. **Persistence (3) + hysteresis (5%)** before a state commits.
5. The **forming bar is excluded** from confirmed history and enters only as a provisional
   endpoint that can never commit a transition.

**Display:** one smooth line of `smoothedRatio - 1` (0 = FLAT) with a 0 reference, labelled
`VOL TREND INCREASING ↗ / FLAT → / DECREASING ↘`.

Tests: `participationTrend.test.ts` (13) — gradual rise/fall, flat, single spike ignored,
sustained spikes, no oscillation, time-of-day ramp → FLAT, surge above seasonal → INCREASING,
unnormalised fallback, forming bar provisional. Plus `vmomOverlay.test.ts` and `vmomV2Render.test.ts`.

Raw volume and Better Volume are unchanged and remain separate.

---

## 4. RAW VOLUME VERIFICATION

Re-audited the pipeline (no changes made to raw values):
- **Historical 1m bars**: provider OHLCV, unmodified.
- **Provider trade IDs**: Alpaca/Webull dedupe by native `tradeId`; Moomoo has none and the
  deduper is deliberately not applied there.
- **Forming-minute accumulation**: `last.volume + size` only for a trade-composed minute; a
  historical bar's volume is never double-counted.
- **Session boundaries / historical-live merge**: unchanged and covered by existing tests.
- **Raw vs projected**: `actualVolume` and `projectedVolume` are separate fields; the projection
  is never merged into a real bar.

**External accuracy vs a synchronized reference: UNVERIFIED** (no synchronized capture available
in this environment).

---

## 5. FUNCTIONAL SETTINGS

A gear in the toolbar opens a **compact overlay** (`SettingsPanel.tsx`) — not a page — with four
sections, every control wired to something real:

- **MARKET DATA**: status (LIVE/DELAYED/STALE/CACHED/DISCONNECTED), provider, last update age,
  freshness, and a per-capability diagnostic table.
- **CHARTS & INDICATORS**: VWAP, ATR, Better Volume, Volume trend, RVOL — the real toggles.
- **PAPER TRADING**: equity, starting balance, realised P&L, **AUTO RISK (1%)** (the exact
  `autoRiskBudgetForEquity`), open positions, FLATTEN ALL / FLATTEN <symbol>.
- **APPLICATION**: fullscreen, reset layout, keyboard shortcuts, version.

No secrets are shown; preferences persist through the existing
`volumeIndicatorPreferences` mechanism. Tests: `SettingsPanel.test.ts`.

---

## 6. MARKET-DATA TRANSPARENCY

New pure `marketDataStatus.ts` distinguishes **LIVE / DELAYED / STALE / CACHED / DISCONNECTED**
from real provider fields and real timestamps:
- **LIVE** requires a recent timestamp (freshness window 20 s) — old data is **never** LIVE.
- **CACHED** is held data with no fresh delivery — including when the market is closed.
- **A CLOSED MARKET IS NOT A DISCONNECTION**: a disconnected provider with held data while
  closed reads CACHED.
- The headline down-weights never-connected capabilities while a real feed is live, so a
  provider that simply does not offer depth cannot make the footer read DISCONNECTED.

The footer's DATA chip now shows the richer word; the full per-capability breakdown is in the
tooltip and Settings. Tests: `marketDataStatus.test.ts`, updated `SystemFooter.render.test.ts`.

---

## 7. TESTS

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | PASS |
| Focused tests (radar row, participation, settings, market-data, perf) | PASS |
| **Full Vitest** | **1976 passed / 3 skipped / 0 failed** (111 files) |
| `cargo check` | PASS (warnings only) |
| `npm run build` | PASS |

---

## 8. RELEASE

- **Version:** 0.1.8 (package.json, tauri.conf.json, Cargo.toml)
- **Installer:** `src-tauri/target/release/bundle/nsis/Dizer Trader_0.1.8_x64-setup.exe`
  - Size 2,736,667 bytes · built 2026-10-10 18:46
  - SHA256 `70db94affe6bf048cddd7ceb2ab2fc475c7a74c89dcc4db457bfdbdd4336ed88`
- Icon: canonical `src-tauri/icons/icon.ico`, SHA256
  `94264075d738586a13e39ef4f10e1fa357deb84edf1613339c75057f174c975f` ✓
- No secrets bundled; `.env` at `%APPDATA%\Dizer Trader\.env` untouched.
- Not installed automatically. No commit / push / reset / clean / stash. OpenD not restarted.

---

## 9. REMAINING NATIVE VERIFICATION

1. **Perceived responsiveness** of crosshair / key-level drag / paper-stop drag / pan-zoom — the
   mechanism changed and the overlay cost dropped ~60×, but the *feel* is unmeasured natively.
2. **F11 / Escape / toolbar fullscreen** timing.
3. **Window fill / resize / high-DPI**.
4. **Daily / 1m / 10m load** against a real provider, and live update latency.
5. **Raw volume vs an external reference.**
6. **Radar / participation trend / Settings** appearance on a live feed.
