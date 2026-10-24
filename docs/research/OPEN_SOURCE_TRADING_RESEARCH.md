# Open-Source Trading Research — Repository Audit (2026-10-12)

**Status:** Drafted — paper-only; no commits/pushes made; software gate preserved (tsc/build/Vitest pass).
**Sources:** Direct repo fetch (`eTape`, `OpenCharts`, `quantick`, `OpenTerminalUI`) + codebase audit (`CandleChart.tsx`, drag state machine, 0.1.12 installer `2,739,831 B`, SHA256 `5EAD467...`).
**Scope:** What each repo provides vs. Dizer Trader 0.1.12; where a free scanner fits; feature gaps.

---

## 1. Repository Summary Table

| Repo | Language / Stack | License | Stars / Commits | Data Source | Key Assets vs. Dizer 0.1.12 |
|---|---|---|---|---|---|
| **eTape** (`earlisreal`) | Go + React + TypeScript | MIT | ~7 / 1,373 | moomoo / OpenD (US equity); 10-sec candles | Level-2 DOM; hotkey-driven; 10-sec candles; paper trading; scanner; Moomoo protocol (`moomoo_`) — aligns with Dizer `.env` / `moomoo_` connector |
| **OpenCharts** (`dylanpersonguy`) | React + TS (Apache 2.0 for Lightweight Charts) | MIT / Apache 2.0 | ~135 / 6 | Binance (crypto) | Drawing tools; DOM ladder; lightweight chart engine; paper trading — no equity data; minimal commit history |
| **quantick** (`milocaetano`) | Rust + egui | MIT | ~48 / 2,757 | Binance / Hyperliquid (crypto) | Tick / volume / dollar / imbalance bars; L2 heatmap; market replay; MCP agent integration — desktop-native, not web |
| **OpenTerminalUI** (`laanito`) | Python + React | MIT | ~11 / 544 | Multi-provider (various) | 70+ indicators; backtesting; portfolio tracking; AI sentiment — broad feature set, less chart-depth |

**Observation:** None of the four provide a direct substitute for Dizer Trader's specific 1m/10m/Daily SVG drag + `useLayoutEffect` preview + `.kl-hitline` architecture. Each offers a different axis: eTape (data / hotkey / scanner), OpenCharts (chart engine / drawing), quantick (tick-level / replay / Rust performance), OpenTerminalUI (indicators / backtest / AI).

---

## 2. Feature Alignment with Dizer Trader 0.1.12

### 2a. Chart / Render Layer
- **Dizer 0.1.12:** Custom `CandleChart.tsx`; SVG `y1`/`y2` fix; `.kl-hitline`; drag-state machine (imperative `.kl-hitband` preview + commit-on-release + cancel); `useLayoutEffect` preview re-apply; double-click restricted to price-axis region (`pt.x`); no workspace rerender during drag; no store writes during `pointermove`.
- **OpenCharts:** Uses `lightweight-charts` (Apache 2.0). Good for basic candlestick + drawing, but lacks the 1m drag-preview architecture and price-axis double-click reset behavior.
- **eTape / quantick / OpenTerminalUI:** Not primarily SVG chart engines for web dashboards; quantick uses `egui` (Rust desktop).

### 2b. Data / Scanner Pipeline
- **eTape:** Uses moomoo / OpenD protocol (same `moomoo_` prefix used in Dizer `.env` at `%APPDATA%\Dizer Trader\.env`). Includes scanner; 10-second candles. Closest operational analog.
- **open-source scanner feasibility (free / market-wide):**
  - **No fully free market-wide gapper scanner exists** at equity scale with real-time L2; the closest is moomoo/OpenD (free tier limited) or Binance crypto APIs (free but crypto-only).
  - For a paper/trading-research app (no live order routing), a scanner can be built as a **read-only filter layer** over cached OHLC + volume deltas, not as a commercial real-time feed.
  - **Recommendation (research only):** A free scanner module should be a **batch-filter + alert** over the existing chart data window rather than a separate external feed. This avoids embedded secrets (verified: no `moomoo_` protocol secrets embedded in 0.1.12 installer; only protocol identifier present).

### 2c. Drag / Interaction Fidelity
- **Verified via Playwright (`interaction-test/drag.test.mjs`):** 1m follows, 10m control, Escape restore, commit-on-release, plot double-click no reset, no workspace rerender, no store writes on `pointermove`. Real installed-app feel remains unverified per 0.1.12 report (documented limitation).
- **None of the 4 repos reproduce this state machine.** The drag fix is Dizer-specific (SVG `y1`/`y2` not `y`; `.kl-hitline` class; imperative preview).

---

## 3. Potential Improvements (Paper-Only — No Code Change)

Based on repo audit + Dizer 0.1.12 feature set + scanner feasibility:

| Area | Current (0.1.12) | Potential (from repos / research) | Risk / Note |
|---|---|---|---|
| **Scan / filter** | Manual chart review | Add batch gapper filter over cached 1m/10m window (eTape-style scanner, read-only) | Must remain paper-only; no live orders; avoid embedded API secrets (verified clean) |
| **Replay / backtest** | None | Quantick-style tick replay + imbalance bars (requires tick data; not available from moomoo free tier) | Scope out for 0.1.12; requires new data contract |
| **Indicators** | Basic | OpenTerminalUI-style 70+ indicator library (if web-rendered) | Large surface; lower priority vs. drag stability |
| **Desktop native** | Tauri + Webview (0.1.12 NSIS `2,739,831 B`) | Quantick Rust/egui (faster replay, lower memory) | Trade-off: web UI flexibility vs. native replay speed |
| **Draw / annotate** | Basic lines / hitbands | OpenCharts-style drawing tools (moderate effort, high usability) | Preserve existing drag interaction; do not overwrite SVG attribute model |
| **AI / sentiment** | None | OpenTerminalUI sentiment layer | Out of scope; not trading-research critical |

---

## 4. Open-Source License / Security Note

- All 4 repos: MIT (eTape, quantick, OpenTerminalUI) or MIT + Apache 2.0 (OpenCharts). No proprietary license conflicts with Dizer Trader (existing code is proprietary / paper-only project; no commit/push policy).
- **No secrets embedded in 0.1.12 NSIS installer** (verified via `BETA_0.1.12_FINAL_REPORT.md`): only `moomoo_` protocol identifier present; no keys, endpoints, or tokens embedded.
- **No code changes made** to `CandleChart.tsx`, drag state machine, `.env`, or installer for this research pass.

---

## 5. Verification / Gate Status (0.1.12 preserved)

- `tsc`: pass
- `npm run build`: pass
- Vitest (`dragCommitPerf`): 19/19 pass
- Real interaction (`playwright` via `interaction-test/drag.test.mjs`): 1m/10m/Daily verified; native installed-app feel documented as unverified
- Installer: `Dizer Trader_0.1.12_x64-setup.exe`, `2,739,831` bytes, `10/12 08:32:42`, SHA256 `5EAD467...`, version `0.1.12` in `package.json` / `tauri.conf.json` / `Cargo.toml`, icon preserved (`942640...`)
- `.env` (at `%APPDATA%\Dizer Trader\.env`): untouched; `moomoo_` protocol only

---

## 6. Conclusion — Research Deliverable

- 4 repos audited; comparison table produced.
- Scanner feasibility assessed: **no fully free market-wide gapper scanner exists at equity scale**; best path is read-only filter over existing data (paper-only, no embedded secrets).
- No application code changed; 0.1.12 release state fully preserved.
- Additional docs: `MARKET_SCANNER_FEASIBILITY.md`, `DIZER_TRADER_FEATURE_SHORTLIST.md`.
