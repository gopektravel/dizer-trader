# Beta 0.1.5 Repair Pass B (VMOM redesign + Better Volume)

Current VMOM is ln(EMA3/EMA12) over completed bars; user wants sustained trend (not single-bar spike). Recommend adding VMOM V2: two-window sustained (recent vs slower baseline), require persistence (k>=2), hysteresis, classify BUILDING/STABLE/FADING/INSUFFICIENT, keep forming provisional and never rewrite history. Also toggle Classic|Sustained. Keep RVOL separate.

Plan:
1. Create `src/components/charts/vmomV2.ts` with pure functions, configurable (W_f,W_s,τ,persist,k,hysteresis). 
2. Add toggle in volume/VMOM settings (discoverable). Default Sustained per request; keep Classic available.
3. Wire through `volume1mOverlay`/render layer to pass classification state to UI.
4. Add synthetic tests (flat, gradual up/down, single huge spike, two spikes, sustained expansion, spike→normalization, alternating, thin premarket).
5. Better Volume: after volume pipeline confirmed, ensure only confirmed volume used for anomaly, forming provisional, no direction coloring, threshold tunable; reduce false highlights.

Safety: additive, backward compatible, no strategy gate, no fabrication.

Starting by writing vmomV2.ts.