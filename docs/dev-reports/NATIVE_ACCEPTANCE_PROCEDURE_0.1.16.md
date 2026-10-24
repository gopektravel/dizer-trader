# Beta 0.1.16 Native Acceptance Procedure (Diagnostic Beta)

NOT A CLAIMED FIX. Requires installed Windows app evidence. This beta contains the full
seven-phase improvement session; nothing below is verified until the user returns the
evidence described here.

## Setup

1. Install `Dizer Trader_0.1.16_x64-setup.exe` (path, size, and SHA256 in
   `docs/dev-reports/BETA_0.1.16_REPORT.md`). Preserve the 0.1.15 installer; do not
   uninstall anything unless you choose to.
2. Launch from Start Menu / desktop (not from source).
3. Click the gear → Settings → confirm the **VERSION** row reads **0.1.16**. If it reads
   anything else, stop and report — the version label is the first acceptance gate.
4. Settings → **ADVANCED DIAGNOSTICS** → toggle diagnostics **ON** only when collecting
   evidence (they are OFF by default; leave them OFF in normal use).

## Drag Test (Phase 2 fix — 2nd and later drags)

5. Select a ticker with visible price movement; switch to the 1m chart.
6. Double-click the plot to reset; create one horizontal level.
7. Drag the **same** level 5 consecutive times (press on the level band, move ~50px,
   release). Each release must commit (price updates in the level label).
8. After drag 5, press **Escape**; confirm no stuck overlay/selection.
9. Click **COPY REPORT** in ADVANCED DIAGNOSTICS and save the clipboard text.
   Pass = 5 consecutive commits. Fail = note which drag failed and whether the level
   stayed at its first price.

## Candle + Time & Sales Freshness (Phase 3 — run while the US session is OPEN)

10. Keep an active ticker selected. Watch **Time & Sales** for 60 seconds and the 1m
    forming candle for Tick movement.
11. Click **COPY REPORT** and save it. In the report compare:
    - `pipeline.providerEventMs` vs `storeUpdateMs` vs `chartUpdateMs`: provider
      advancing while store/chart do not → rows arrive but die in routing/admission;
      nothing advancing → provider-side silence (or closed market — check session first).
    - `tape.incoming` vs `accepted` vs `rejected`: `incoming == accepted + rejected`
      always. `rejected > 0` with `accepted == 0` → single-exchange (IEX) prints diverted
      to monitoring-only, or a non-routed supplier (check Quotes/Depth supplier vs
      bars/trades supplier in MARKET DATA).
    - Per-capability ages in MARKET DATA: quotes fresh (<10s) + bars/trades stale means
      admission starvation, NOT market closure (a closed market reads CACHED, never LIVE).
12. Save the report as `DIZER_NATIVE_0.1.16_EVIDENCE_<ticker>_<date>.txt`, unedited.

## Settings + Paper Trading + CSV Export (Phases 4–5)

13. Settings sections must read, in order: MARKET DATA, PAPER TRADING, CHARTS &
    INDICATORS, ADVANCED DIAGNOSTICS, APPLICATION.
14. PAPER TRADING: flip **Paper entries enabled** OFF and confirm no new entries fire
    while positions/stops/history remain; flip back ON.
15. Edit **STARTING BALANCE**: with no activity it applies at once; with an open
    position/history it must ask for CONFIRM first (CANCEL keeps the old value).
16. Edit **AUTO RISK %** (e.g. 2); confirm the RISK PER NEW ENTRY dollars update.
17. With at least one recorded fill, **EXPORT TRADES (CSV)** must download
    `dizer-paper-trades-<date>.csv` with header
    `timestamp_et,timestamp_ms,symbol,side,quantity,price,fees,realized_pnl_usd,order_id,trade_id,kind,setup`.
    With zero fills the button must be disabled.
18. RADAR: remove the active ticker from the list; charts keep showing it with a
    `VIEWING <SYM> · NOT ON RADAR` note. That is intended (selection is independent of
    list membership), not a bug.

## Share Evidence

19. Send the evidence file(s) plus: Windows version, install path, VERSION row value,
    drag 1–5 results, T&S observation, and whether each step above passed.

## Do Not Claim Without Evidence

- No claim the drag fix works natively until 5 consecutive native drags pass.
- No claim bars/trades are live until a market-open report shows advancing stages and
  accepted prints.
- No real-money trading exists in this app (paper engine only; broker writes throw).

## Preservation Note

Previous installers (0.1.12–0.1.15) remain untouched. No source edits, no OpenD restart,
no credential changes are required for this procedure.
