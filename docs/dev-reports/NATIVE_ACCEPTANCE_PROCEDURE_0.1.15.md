# Beta 0.1.15 Native Acceptance Procedure (Diagnostic Only)

NOT A CLAIMED FIX. Requires installed Windows app evidence.

## Setup
1. Install `Dizer Trader_0.1.15_x64-setup.exe` (if built; else test on 0.1.14 with diagnostic source).
2. Launch from Start Menu / desktop (not from source).
3. Click gear → Settings → DIAGNOSTICS → toggle **Live-market diagnostics ON**.

## Drag Test (Key Evidence for Task 1/2/7)
4. Select a ticker with visible price movement (e.g., active symbol).
5. Switch to 1m chart.
6. Double-click plot to reset; create one horizontal level (`.kl-hitline`).
7. Drag the **same** level 5 consecutive times. Each drag: press on `.kl-hitband`, move ~50px up/down, release. Observe level commits (price updates in level label).
8. After drag 5, press **Escape**. Confirm drag state resets (no stuck overlay).

## Evidence to Observe (Without Dev Tools)
- Settings panel shows `MAGIC` row after enabling diagnostics? No — it shows bounded aggregated counters; observe only through **Copy Report** button in DIAGNOSTICS section.
- Click **Copy Report** after drag sequence. Save clipboard text.
- If second+ drag fails: note if level stays at first price (`commitHappened` false) or `.kl-hitband` does not respond.

## Time & Sales + Candle Freshness (Task 2/4/8)
9. Keep an active ticker selected (symbol visible in TickerBar).
10. Watch **Time & Sales** panel for 60 seconds. Count visible prints vs rapid price moves.
11. Check `TimeAndSalesPanel`: bounded 300-row buffer; no overflow message expected.
12. In copied diagnostic report, compare:
    - `quoteAgeMs` vs `candleAgeMs` vs `feedAgeMs`
    - If all > 40,000 ms (40s) → stale pipeline (provider/subscription or market inactive)
    - If `subActive=false` + `incoming>0` → broken subscription (not market silence)
    - If `subActive=true` + `incoming=0` → market inactive / no trades

## Interpretation Guide (No Invented Frequencies)
- `providerEventMs`: most recent quote/trade arrival timestamp
- `storeUpdateMs`: when candle/store updated
- `lastCommitPrice`: price committed by last drag release
- `hitLineExists`: whether `.kl-hitline` SVG exists after drag (evidence for second drag failure)
- `overlayVisible`: whether drag overlay was visible at pointerdown

## Share Evidence
13. Copy clipboard report to text file named: `DIZER_NATIVE_0.1.15_EVIDENCE_<ticker>_<date>.txt`
14. Send file (do not edit). Include: Windows version, native app install path, whether drag 2–5 succeeded, T&S print count observed, and clipboard content.

## Do Not Claim Fix Without Evidence
- This procedure is for evidence collection only.
- No claim that Beta 0.1.15 fixes drag failure until user reports 5 consecutive native drags passing.
- No claim that T&S updates instantly until user compares rapid price moves vs visible prints.

## Preservation Note
All previous installers (0.1.12 / 0.1.13 / 0.1.14) remain untouched. `.env` and open-source safeguards preserved. No source edits required for this procedure.
