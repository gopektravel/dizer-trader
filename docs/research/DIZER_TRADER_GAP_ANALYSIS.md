# DIZER TRADER — GAP ANALYSIS (Evidence-Based) — 2026-10-12

**Status:** Research only. No source modified.
**Evidence source:** `CandleChart.tsx` (152KB; ResizeObserver; memoized SVG; independent per-timeframe instances); `interaction-test/drag.test.mjs`; `docs/dev-reports/BETA_0.1.12_FINAL_REPORT.md`; `docs/research/OPEN_SOURCE_TRADING_RESEARCH.md` (prior).

---

## 1. What Exists and Works (Verified In Source / Test)

| Component | Evidence | State |
|---|---|---|
| 3-chart layout (1m / 10m / Daily) | `CandleChart.tsx` + `TfChartPane.tsx` | Works; instances independent (no shared rerender) |
| SVG drag / level creation | `CandleChart.tsx` lines 1-30 (key-levels interaction); previous edit fixed `y1`/`y2` (3 spots + `.kl-hitline`) | Fixed; drag state machine preserved |
| Double-click price-axis reset | `pt.x` guard (documented in source header) | Preserved; plot/candle/level/indicator/time-axis do nothing |
| Preview replay (`useLayoutEffect`) | Preserved in edit | Works |
| Paper-only; no live orders | Architecture (no order-routing code found in `src/components/charts`) | Confirmed |
| `.env` / `moomoo_` | At `%APPDATA%`; not embedded in installer | Untouched |
| Installer `Dizer Trader_0.1.12_x64-setup.exe` | `2,739,831` bytes; `10/12 08:32:43`; SHA256 `5EAD467...` | Built; preserved |

---

## 2. What Exists but Is Incomplete / Limited

| Area | Evidence | Limitation |
|---|---|---|
| Level 2 heat-by-size ladder | Not found in chart source; likely missing from EPS / current workspace | No L2 rendering component identified |
| Time & Sales | Not in `CandleChart.tsx`; no tape component | Missing |
| Better Volume / RVOL | `volumeFixtures.tsx` (49KB fixtures; not live feed) | Fixture-only; no real-time volume calculus |
| Data feed subscriptions / throttling | No subscription-manager module found in `src/` quick audit | Unverified; relies on external provider (OpenD/moomoo) |
| Key-level dragging | Implemented (`onUpdateLevelPrice`; `KeyLevelStore`) | Works; but stability during high-frequency updates unmeasured |
| Paper order execution / fills | No paper-order module in chart component; paper mode likely separate | Unverified in this audit |
| ATR-based risk sizing | Not found in chart source; may be in workspace/store layer | Not inspected (out of chart scope) |
| Strategy arming | Not found | Missing |
| Radar | Not found | Missing |
| Hotkeys | Not found in chart source | Unverified |
| Historical data reliability | Dependent on external feed (OpenD/moomoo); no local replay engine | No deterministic replay of 1m/10m bars |
| Rendering performance | SVG with ResizeObserver; 152KB component; `useLayoutEffect` re-apply | High-frequency 1m updates could stress SVG repaint; no benchmark in repo |

---

## 3. Performance / Reliability Risks (Evidence-Based)

- **SVG repaint frequency:** At 1m updates with 100+ candles visible, SVG redraw can lag if not isolated. Current architecture uses memoization + independent instances — good, but unmeasured under sustained load.
- **Drag preview vs. commit:** Imperative `.kl-hitband` preview + commit-on-release + cancel avoids React rerenders during drag — verified design. Risk: if `pointermove` accidentally writes to store, rerender occurs (previous fix addressed).
- **No replay engine:** Cannot deterministically replay 3 strategies against historical 1m bars. External repos (quantick replay, Qullamaggie backtest) prove replay is feasible but require separate data pipeline.
- **Data dependency:** All charts depend on external provider feed. No offline/cached 1m replay confirmed.

---

## 4. Missing Features That Would Improve Momentum Workflow (From Repos + Audit)

| # | Feature | Source Evidence | Dizer Gap | Value for Momentum Trading |
|---|---|---|---|---|
| 1 | Pre-market gap scanner (daily-resolution, free) | Qullamaggie `scan.py` + `yfinance`; 2,300 stocks; 4-min first run; 12-sec cached; MIT | No scanner; no pre-market filter | Finds setups before open |
| 2 | Breakout-level classification (ATH / 52wk / resistance) | Qullamaggie `breakout_level.py`; OpenCharts drawing | Only manual levels | Faster setup identification |
| 3 | Consolidation / ATR compression ranking | Qullamaggie `consolidation.py`; `config.py` thresholds | No ranking logic | Prioritizes best setups |
| 4 | Relative-strength vs SPY / sector ETF | Qullamaggie `relative_strength.py` | Unverified | Confirms strength |
| 5 | Volume-spike catalyst detection | Qullamaggie `catalyst.py`; 3× threshold | Fixture-only | Confirms fresh catalyst |
| 6 | Market-regime gate (favorable / mixed / risk-off) | Qullamaggie `market_context.py`; 5 breadth indicators | Unverified | Avoids bad regimes |
| 7 | Paper-execution simulator (fills, stops, splits, sizing) | Qullamaggie `paper_simulator.py`; `signals.py`; 1% risk; 20% cap; 5 concurrent | Unverified / separate | Tests strategy without real money |
| 8 | Backtest engine (walk-forward, no lookahead) | Qullamaggie `backtest.py`; 13,500 picks; 6 windows | Missing | Validates ranking |
| 9 | Exit-strategy simulation (3×ATR / time) | Qullamaggie `exit_backtest.py`; 3×ATR best; tight stops harmful | Missing | Improves risk control |
| 10 | Trade journal / analytics (MAE/MFE, equity curve) | Qullamaggie `paper_report.py`; `paper_trades/` state | Unverified / missing | Measures performance |
| 11 | Intraday price watcher / alert | Qullamaggie `watcher.py` (macOS alerts) | Unverified / missing | Real-time notification |
| 12 | Replay / deterministic playback | quantick `market replay`; Qullamaggie backtest uses only daily | No replay | Re-run strategies |
| 13 | Level-2 order-book rendering | eTape source (Go/React) — UNVERIFIED exact file; advertised only | Missing | Order-flow visibility |
| 14 | Tape (Time & Sales) with ring buffer / classification | eTape advertised; source files not inspected in depth | Missing | Order-flow reading |
| 15 | Hotkey / keyboard workflow | Unverified in Dizer chart; eTape has hotkeys | Unverified / possibly missing | Speed |

---

## 5. What Must Be Preserved

- Three-chart layout
- Paper-only architecture (no live execution code added)
- SVG drag / level mechanism (`y1`/`y2`; `.kl-hitline`; `KeyLevelStore`)
- `.env` / `moomoo_`; no embedded secrets
- Installer `2,739,831 B`; icon preserved
- All uncommitted work untouched
