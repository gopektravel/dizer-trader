# Dizer Trader Feature Shortlist — Derived from Open-Source Audit + 0.1.12 Gate (2026-10-12)

**Policy:** Paper-only; no commits/pushes; preserve 0.1.12 release (`tsc`/build/Vitest pass; `dragCommitPerf` 19/19; installer `2,739,831 B`; SHA256 `5EAD467...`).

---

## Priority: Preserve (Already Verified — Do Not Change)

- 1m / 10m / Daily drag state machine (SVG `y1`/`y2`; `.kl-hitline`; `useLayoutEffect` re-apply; double-click price-axis `pt.x` check)
- No workspace rerender during drag; no store writes on `pointermove`
- Real interaction test (`playwright`) passes
- `CandleChart.tsx` 3-spot correction preserved
- `.env` / `moomoo_` protocol untouched

---

## Corrected Top-5 Feature Ranking (Evidence + Effort, 2026-10-12)

**Note:** Ranked by trading usefulness to Dizer's intraday momentum workflow, not impressiveness. Backtest claims from Qullamaggie are REPORTED ONLY — not independently reproduced.

| Rank | Feature | Evidence Source | Dizer Relevance | Effort | Risk to 0.1.12 |
|---|---|---|---|---|---|
| 1 | Daily pre-market scan / watchlist | Qullamaggie `scan.py`; 2,300 stocks; 52.4% 5d reported; $0; MIT | Helps identify premarket gappers for 1m/10m inspection; does NOT replace execution | Low | None (separate module) |
| 2 | Paper-simulator fill realism (book-walk, partial, gap-down at open) | Qullamaggie `paper_simulator.py`; README | Improves paper confidence; uses existing chart data | Low-Med | None if separate |
| 3 | L2 DOM ladder (canvas / light HTML) | eTape `engine/` (verified folder; functions uninspected) | Order-flow visibility; needs OpenD L2 entitlement | Med | Low (add-on) |
| 4 | Tape ring buffer (Time & Sales) | eTape `engine/` (verified folder; functions uninspected) | Order-flow reading; separate feed | Med-High | Low (add-on) |
| 5 | Replay / deterministic backtest over 1m/10m | Qullamaggie `backtest.py`; quantick replay concept | Validates strategies; requires new data pipeline | High | None if separate |

**Rejected / Not Recommended:** Changing Volcano/Hammer/Floor Break/ATR/4R/10R rules based on Qullamaggie's 5-day/10-day multi-day backtest — unrelated strategy typography.

---

## Best Reusable Components (Verified Source Paths)

- Qullamaggie `scanner/factors/` (6 factor files listed) — concept only; code not inspected line-by-line
- Qullamaggie `paper_simulator.py`, `signals.py` — logic concept; not copy-paste
- eTape `engine/` Go architecture — design pattern only (canvas imperative render, SQLite journal)
- No direct code component can be reused without rewrite (different language/stack)

---

## Priority: Not Recommended (Risk to 0.1.12 Gains)

- Replace SVG chart with `lightweight-charts` engine (would break `.kl-hitline` / `y1`/`y2` drag fix)
- Add live external scanner feed (risk of embedded secrets / `.env` changes)
- Replace Tauri / webview with Rust native (quantick model) — large scope; unverified native feel already documented as gap

---

## Next Steps (Research Only)

1. Confirm `docs/research/` files completed (`OPEN_SOURCE_TRADING_RESEARCH.md`, `MARKET_SCANNER_FEASIBILITY.md`, `DIZER_TRADER_FEATURE_SHORTLIST.md`).
2. Confirm installer SHA256 / path in final message (`Dizer Trader_0.1.12_x64-setup.exe`, `2,739,831 B`, `10/12 08:32:42`).
3. No app/code modifications; preserve 0.1.12 state.
