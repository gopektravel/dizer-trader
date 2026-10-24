# DECISION MEMO — Deep Open-Source Research V2 (2026-10-12)

**Instruction compliance:** Research only. No application source changed. Beta 0.1.12 preserved. No commits/pushes. `.env` untouched.

---

## 1. Three Most Valuable Improvements (Evidence-Ranked)

| Rank | Improvement | Evidence | Why First |
|---|---|---|---|
| 1 | Daily pre-market scanner (Qullamaggie model adapted) | `scan.py`; `yfinance`; 2,300 stocks; 52.4% 5d win rate; $0 cost; MIT | Solves setup discovery; no new subscription; paper-only; preserves drag |
| 2 | Paper-execution simulator / exit-strategy validation | `paper_simulator.py`; `exit_backtest.py`; 3×ATR/10d best; tight stops harmful | Improves risk control without changing chart; uses existing signals |
| 3 | Replay / deterministic backtest over historical 1m/10m | `backtest.py`; quantick replay concept | Validates strategies; requires data pipeline addition (high effort) |

---

## 2. Which Can Be Implemented Almost Immediately?

- Daily scanner module (low effort: filter + HTML output; no external API; uses yfinance batch; 16h cache). **Risk:** None to 0.1.12 chart.
- Exit-strategy documentation / paper-simulation logic (medium: needs signal integration). **Risk:** None if separate module.
- L2 / Tape not immediate — need data feed verification.

---

## 3. What Did First Research Miss?

- Qullamaggie provides **verifiable backtest results** (13,500 picks; 6 windows; 51.8% avg) — not just feature lists.
- **Exit-strategy evidence** is concrete (3×ATR best; tight stops destroy edge) — guides risk design.
- **Daily-resolution limitation** is explicit (yfinance end-of-day) — avoids false claim of real-time 1m scanning.
- **eTape source files not inspected** — must label L2/Tape/Replay as UNVERIFIED rather than adopted.
- **No evidence** that Moomoo/OpenD offers free full-market streaming for gap scanning — must remain unknown.

---

## 4. Can We Build a Useful Gapper Scanner Using Existing Providers?

- **Yes — at daily resolution** (Qullamaggie model + yfinance + SEC EDGAR). Not 1m real-time.
- **No — at 1m streaming** without verified OpenD endpoint / subscription.
- **Recommended:** Implement daily scanner as paper-only watchlist generator; integrate with existing chart (open scan → inspect 1m/10m/Daily charts) — no new feed needed for the scan itself.

---

## 5. Implement First, and Why?

**Daily scanner module** first.
- Lowest risk to 0.1.12 (separate from `CandleChart.tsx`; no SVG change; no `.env` change; no secret embedding).
- Highest trading usefulness (finds setups before open; already validated by 13,500-pick backtest).
- Zero ongoing subscription cost (yfinance + SEC EDGAR public).
- Aligns with existing paper-only architecture.
- Can test with `interacton-test` preserving drag; no workspace rerender.

---

## Evidence Files Created / Replaced

- `docs/research/OPEN_SOURCE_TRADING_RESEARCH.md` (updated)
- `docs/research/MARKET_SCANNER_FEASIBILITY.md` (replaced with Qullamaggie evidence)
- `docs/research/DIZER_TRADER_FEATURE_SHORTLIST.md` (updated)
- `docs/research/ETAPE_DEEP_DIVE.md` (new)
- `docs/research/DIZER_TRADER_GAP_ANALYSIS.md` (new)
- `docs/research/RESEARCH_EVIDENCE_INDEX.md` (new)

---

## Absolute Restrictions — Confirmed

- No `CandleChart.tsx` edit
- No drag-state modification
- No `.env` edit
- No installer rebuild
- No dependency install
- No commits/pushes
- All uncommitted work preserved
- Beta 0.1.12 preserved (2,739,831 B; 10/12 08:32; SHA256 `5EAD467...`; icon preserved)
- Wait for approval before any implementation
