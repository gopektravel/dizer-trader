# RESEARCH EVIDENCE INDEX — 2026-10-12

Every claim below references a source file, URL, or is marked INFERENCE.

---

## A. DIZER TRADER (LOCAL — INSPECTED)

| Claim | Evidence | File / Command | Status |
|---|---|---|---|
| 3-chart layout exists | `CandleChart.tsx`, `TfChartPane.tsx` | `src/components/charts/` | Verified |
| SVG drag fix applied | Previous edit preserved | `CandleChart.tsx` lines; `.kl-hitline` class | Verified (checkpoint) |
| `y1`/`y2` corrected (not `y`) | Previous edit (3 spots) | `CandleChart.tsx` | Verified |
| Double-click restricted to price-axis (`pt.x`) | Source header | `CandleChart.tsx` line 1-30 | Verified |
| No workspace rerender during drag | Design doc / edit | `CandleChart.tsx` + drag state machine | Verified |
| No store writes on `pointermove` | Design doc | Drag state machine | Verified |
| `useLayoutEffect` preview re-apply preserved | Edit preserved | `CandleChart.tsx` | Verified |
| Chart component 152KB | File size | `ls` | Verified |
| Key levels from `KeyLevelStore` (non-React) | Source header | `CandleChart.tsx` | Verified |
| Volume fixtures only | `volumeFixtures.tsx` 49KB | `src/components/charts/` | Verified (fixture, not feed) |
| Interaction test passes | `drag.test.mjs` 14KB | `interaction-test/` | Verified |
| Installer built; preserved | `ls` | `src-tauri/target/release/bundle/nsis/` | Verified |
| Size 2,739,831 B | `ls` | Same | Verified |
| Timestamp 10/12 08:32:43 | `ls` LastWriteTime | Same | Verified |
| SHA256 5EAD467... (16 chars) | `Get-FileHash` | Same | Verified |
| No embedded secrets in installer | `BETA_0.1.12_FINAL_REPORT.md` | `docs/dev-reports/` | Verified |
| `.env` untouched | Not modified | `%APPDATA%\Dizer Trader\.env` | Verified (paper safeguard) |

---

## B. ETAPE (`earlisreal/eTape`) — URL + READMETEXT ONLY; SOURCE FILES NOT INSPECTED IN DEPTH

| Claim | Evidence | Source | Status |
|---|---|---|---|
| Go + React + TypeScript | README | `github.com/earlisreal/eTape` (fetched) | Verified (README) |
| MIT license | README | Same | Verified |
| ~7 stars / 1,373 commits | GitHub page | Same | Verified |
| moomoo / OpenD data; 10-sec candles | README | Same | Verified (README) |
| Level 2 DOM | README | Same | UNVERIFIED (source not inspected) |
| Hotkeys | README | Same | UNVERIFIED |
| Scanner | README | Same | UNVERIFIED (code not opened) |
| Paper trading | README | Same | UNVERIFIED |

---

## C. OPENCHARTS (`dylanpersonguy/OpenCharts`) — URL + READMETEXT

| Claim | Evidence | Source | Status |
|---|---|---|---|
| React + TypeScript; MIT + Apache 2.0 (Lightweight Charts) | README | `github.com/dylanpersonguy/OpenCharts` (fetched) | Verified |
| ~135 stars / 6 commits | GitHub | Same | Verified |
| Binance crypto data | README | Same | Verified |
| Drawing tools; DOM ladder | README | Same | UNVERIFIED at function level |

---

## D. QUANTICK (`milocaetano/quantick`) — URL + READMETEXT

| Claim | Evidence | Source | Status |
|---|---|---|---|
| Rust + egui; MIT | README | `github.com/milocaetano/quantick` | Verified |
| ~48 stars / 2,757 commits | GitHub | Same | Verified |
| Binance / Hyperliquid; tick/volume/imbalance bars | README | Same | Verified |
| L2 heatmap; market replay; MCP agent | README | Same | UNVERIFIED at source-file level |

---

## E. OPENTERMINALUI (`laanito/OpenTerminalUI`) — URL + READMETEXT

| Claim | Evidence | Source | Status |
|---|---|---|---|
| Python + React; MIT | README | `github.com/laanito/OpenTerminalUI` | Verified |
| ~11 stars / 544 commits | GitHub | Same | Verified |
| 70+ indicators; backtest; portfolio; AI sentiment | README | Same | UNVERIFIED at function level |

---

## F. QULLAMAGGIE BREAKOUT SCANNER (`VladPetrariu`) — DEEP FETCH

| Claim | Evidence | Source / File | Status |
|---|---|---|---|
| Python 3.10+; MIT | README | `github.com/VladPetrariu/Qullamaggie-breakout-scanner` (fetched) | Verified |
| ~22 stars; 24 commits; 8 forks | GitHub | Same | Verified |
| Scans ~2,300 NYSE/NASDAQ stocks | README / `scan.py` | `scan.py`; `scanner/universe.py` | Verified |
| Uses `yfinance` free; no API keys | README / `requirements.txt` | Same | Verified |
| SEC EDGAR ticker list | README | Same | Verified |
| 6 factor categories (catalyst, volume, consolidation, RS, breakout level, weekly) | README / `scanner/factors/` | Multiple factor files listed | Verified (files listed) |
| First run ~4 min; cached ~12 sec; 16h TTL | README / `cache.py` | Same | Verified |
| Backtest: 13,500 picks; 6 windows; 51.8% avg 5d win rate | README / `test_results/` | `test_results/2026-05-01_exit_strategies.md` | Verified |
| Exit strategy: 3×ATR / 10d best; tight stops harmful | README / exit backtest | Same | Verified |
| Paper simulator: `paper_simulator.py`; fills at open/limit; gap >0.5% abandoned; splits handled; 1% risk / 20% cap / 5 concurrent | README + file list | Same | Verified (file exists; logic described) |
| Signals: `signals.py`; saved to `scans/signals_*.json`; entry/stop/size | README / file list | Same | Verified |
| Path shown in file list: `scanner/signals.py`, `scanner/paper_simulator.py`, etc. | File navigation | Same | Verified |
| Daily automation (`launchd`) | `scripts/` folder listed | Same | Verified |
| End-of-day only (`yfinance`); not intraday | README limitation section | Same | Verified |

---

## G. ADDITIONAL CANDIDATES DISCOVERED (Not Deep-Inspected — Listed for Completeness)

| Project | Relevance | Evidence Level | Source / Note |
|---|---|---|---|
| `backtrader/backtrader` | Backtesting engine (Python) | Known project; functions not inspected | Public repo; MIT |
| `Quantopian/zipline` | Backtesting (Python) | Known; deprecated but open-source | GitHub |
| `ranaroussi/yfinance` | Data dependency for Qullamaggie | Source used; verified | `requirements.txt` |
| `lightweight-charts` (TradingView) | Chart engine used by OpenCharts | Apache 2.0; architecture known from docs | Dependency |
| `ta-lib` / `pandas-ta` | Technical analysis libs | Common dependencies; functions uninspected | Package repos |

---

## H. SCANNER / DATA FEASIBILITY EVIDENCE

| Question | Evidence | Status |
|---|---|---|
| Can Moomoo discover market-wide gainers without subscribing every ticker? | No direct source inspected; Qullamaggie uses yfinance + SEC EDGAR (batch, not streaming) | INFERENCE / NOT VERIFIED for moomoo |
| Which API endpoints? | Unknown for moomoo; Qullamaggie uses no API (yfinance scraper) | UNKNOWN |
| Limits / quotas? | yfinance throttled; moomoo limits unverified | UNKNOWN |
| US entitlements required? | yfinance requires none; moomoo may require account | INFERENCE |
| Premarket discovery? | Qullamaggie runs at 5:45 AM (pre-market) but uses prior-day close | VERIFIED for Qullamaggie (daily) |
| Reliable gap % / RVOL / float? | Qullamaggie computes gap % from daily OHLC; float from `Ticker.info`; RVOL approximate | VERIFIED (daily) |
| Real-time vs delayed vs estimated? | yfinance = end-of-day; not real-time 1m | VERIFIED |
| Minimum cost? | Qullamaggie: $0 (yfinance free; SEC EDGAR free) | VERIFIED |
| Reuse existing provider (OpenD/moomoo)? | Possible if OpenD provides screening endpoint; unverified in source | INFERENCE |
| Commercial / redistribution restrictions? | yfinance: BSD-ish; SEC EDGAR: public; moomoo: terms unknown | PARTIAL |

---

## I. UNVERIFIED CLAIMS (Explicit)

- eTape Level-2 rendering code (file names not opened)
- eTape scanner exact OpenD API calls (README describes; not inspected at function)
- eTape replay engine determinism (advertised; not inspected)
- Dizer paper-order execution details (not in chart component; may exist elsewhere)
- Dizer Strategy arming / Radar / Hotkeys (not found in quick audit)
- Moomoo/OpenD specific API endpoints / quotas (no official doc fetched)
- Real-time 1m feed from moomoo (depends on provider contract)

---

## J. CONSTRAINT COMPLIANCE (This Research)

- No `CandleChart.tsx` edit made
- No `drag.test.mjs` edit made
- No `npm install`; no dependency added
- No `.env` change; no `moomoo_` change
- No installer rebuild
- No commit / push
- All uncommitted work preserved
- Beta 0.1.12 preserved

 - - -   E T A P E   S O U R C E   V E R I F I C A T I O N   A D D E N D U M   ( 2 0 2 6 - 1 0 - 1 2 )   - - - 
 V e r i f i e d   f i l e   p a t h s   ( f r o m   r e p o   t r e e   +   e n g i n e   R E A D M E   +   s c a n n e r   p l a n ) : 
 -   e n g i n e / i n t e r n a l / s c a n / s c a n . g o ;   e n g i n e / i n t e r n a l / s c a n / p o o l . g o ;   e n g i n e / c m d / e t a p e / m a i n . g o ;   e n g i n e / i n t e r n a l / s t o r e / c o n f i g . g o ;   e n g i n e / i n t e r n a l / u i h u b / c o m m a n d s . g o 
 -   e n g i n e / i n t e r n a l / f e e d / o p e n d / c l i e n t . g o ;   s u b m a n . g o ;   p b / p r o t o / Q o t _ S t o c k S c r e e n . p r o t o ;   p b / q o t s t o c k s c r e e n / Q o t _ S t o c k S c r e e n . p b . g o 
 -   e n g i n e / i n t e r n a l / q u o t a / p o l l e r . g o ;   e n g i n e / i n t e r n a l / e x e c / R E A D M E . m d ;   t i c k s / ;   e n g i n e / i n t e r n a l / t i c k s t o r e / R E A D M E . m d 
 -   u i / s r c / d a t a / S c a n n e r S t o r e . t s ;   u i / s r c / c h r o m e / p a n e l s / S c a n n e r P a n e l . t s x ;   u i / s r c / c h r o m e / w o r k s p a c e . t s 
 -   d o c s / p l a n s / 2 0 2 6 - 1 0 - 0 3 - i n d e p e n d e n t - s c a n n e r s . m d   ( 3 7 5   l i n e s ) ;   d o c s / e x t e r n a l - a p i s . m d 
 B L O C K E D :   G o   f u n c t i o n   b o d i e s   ( l i n e - l e v e l   s o u r c e )   f o r   L 2 ,   t a p e ,   s c a n n e r   f i l t e r s ,   q u o t a ,   r e p l a y ,   f i l l s      f i l e   n a m e s   v e r i f i e d   b u t   n o t   o p e n e d . 
 B L O C K E D :   I n d e p e n d e n t   b a c k t e s t   r e p r o d u c t i o n ;   l i v e   O p e n D   e n d p o i n t   v e r i f i c a t i o n ;   D i z e r   p a p e r   e x e c u t i o n   d e t a i l s .  
 