# MARKET DATA & SCANNER FEASIBILITY — Independent Evidence V2 (2026-10-12)

**Scope:** Independent; evidence-based; no claim without source.
**Key new evidence:** Qullamaggie `scan.py` uses `yfinance` + SEC EDGAR; no API keys; scans 2,300 NYSE/NASDAQ daily; 4-min first run; 16h TTL; end-of-day only.
**Dizer context:** Existing `.env` uses `moomoo_`; provider connection exists; no embedded secrets.

---

## 1. Moomoo / OpenD — Evidence Assessment

**Status:** Official docs not fetched; source code of OpenD not inspected.
**Inferred from Dizer `.env` + common knowledge:** OpenD (Moomoo's open-data platform) provides market data via a subscribe/stream model.
**Critical unknowns (must verify before claiming scanner viability):**
- Does OpenD provide a market-wide scanner endpoint (e.g., top gainers / volume leaders), or only per-ticker subscriptions?
- What are the documented subscription limits / notification caps?
- Is premarket discovery supported via OpenD?
- What US entitlements are required (basic vs professional vs institutional)?
- Are gap %, RVOL, float available via OpenD, or only via separate feeds?
- Is redistribution / commercial use permitted for derived scanner output?

**Distinction (critical):**
- Provider-generated top movers ≠ full-market snapshot ≠ full-market streaming ≠ scanning a predefined universe ≠ scanning only open chart symbols.
- Qullamaggie scans a predefined universe (SEC EDGAR tickers) with batch download — not streaming.
- A Dizer scanner using OpenD could be either (a) batch scan at open using cached provider list, or (b) streaming scan of open symbols only — these are not equivalent.

---

## 2. Qullamaggie Scanner — Verified Architecture (Free, Daily)

| Element | Evidence | File / Source |
|---|---|---|
| Data download | `yfinance` (Yahoo Finance scraper) | `requirements.txt`; `data.py` |
| Ticker universe | SEC EDGAR `company_tickers_exchange.json` | `universe.py`; README |
| Filter | Price >= $5; 20-day avg volume >= 500K | `config.py`; README |
| Batch size | 500 chunks | `data.py`; README |
| Cache | Parquet + JSON; 16h TTL | `cache.py`; README |
| Factors | 6 categories (catalyst, volume, consolidation, RS, breakout, weekly) | `scanner/factors/*.py` (listed) |
| Ranking | Quality count → HH/HL → ATR compression → ABR distance | `ranking.py`; README |
| Output | Self-contained HTML + JSON `scans/signals_*.json` | `dashboard.py`; README |
| Paper execution | `paper_simulator.py`; 1% risk; 3×ATR stop; time exit | README; file list |
| Backtest | Walk-forward; 13,500 picks; 6 windows | `backtest.py`; `test_results/` |
| No API keys | README badge; `yfinance` free | Verified |

**Implications for Dizer:**
- A daily-resolution scanner is feasible with zero subscription cost.
- Not suitable for 1m intraday gap detection (yfinance is end-of-day).
- Could be integrated as a pre-market watchlist generator (run at 5:45 AM; open results at 9:30).
- Does not replace 1m chart drag / level functionality.

---

## 3. Answered Questions (Evidence-Based)

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | Can Moomoo discover market-wide gainers without every ticker? | Unknown — depends on OpenD endpoint; not verified in fetched sources | INFERENCE / UNKNOWN |
| 2 | Which specific API endpoints? | Unknown for moomoo; Qullamaggie uses none (yfinance) | UNKNOWN |
| 3 | Documented limits? | yfinance throttled; moomoo limits unknown | PARTIAL |
| 4 | US entitlements required? | yfinance: none; moomoo: unknown | INFERENCE |
| 5 | Premarket discovery? | Qullamaggie runs 5:45 AM; uses prior close | VERIFIED (daily) |
| 6 | Reliable gap %, RVOL, float? | Gap %: yes (daily OHLC); Float: yes (yfinance); RVOL: approximate | VERIFIED (Qullamaggie) |
| 7 | Real-time / delayed / estimated / unavailable? | yfinance = delayed (end-of-day); not real-time 1m | VERIFIED |
| 8 | Minimum practical cost? | $0 (Qullamaggie model) | VERIFIED |
| 9 | Reuse existing provider connections? | Possible if OpenD exposes scanning; unverified | INFERENCE |
| 10 | Commercial / redistribution restrictions? | yfinance: BSD-like; SEC: public; moomoo: unknown | PARTIAL |

---

## 4. Conclusion — Scanner Feasibility for Dizer 0.1.12

- **Free, useful pre-market scanner is feasible** using Qullamaggie's model (yfinance + SEC EDGAR, daily, 2,300 stocks, zero cost, no API keys, MIT).
- **Not viable for 1m real-time scanning** — yfinance is end-of-day; no 1m feed without provider subscription.
- **Moomoo/OpenD integration for scanning is unverified** — exact endpoints, quotas, premarket support, and data fields (gap/RVOL/float) must be confirmed before designing adapter.
- **Recommendation:** Implement daily-resolution scanner as paper-only module; do not replace chart drag / SVG; do not embed secrets; preserve `.env`.
