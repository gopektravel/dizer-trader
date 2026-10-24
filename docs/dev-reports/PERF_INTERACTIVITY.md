# Performance Interactivity — Verified Changes (Beta 0.1.6 Phase 2) — NOT CLAIMED AS 60FPS

ACTUAL CHANGE MADE:
- `CandleChart.tsx`: `setCrosshair` replaced with `crosshairRef.current = visual` for pointermove.
- React state `crosshair` only updated when `dragging || levelDragRef || priceScaleDragRef` is true.
- `useMemo` for `hoverLevel`, `cross`, `cursor`, `ghostPrice` now reads from `crosshairRef.current ?? crosshair` so visual updates don't require React commits.

NOT VERIFIED (requires installed Windows app):
- Actual pointer-to-crosshair latency (no native profiler available).
- Full workspace rerender count per pointermove (measured via React DevTools, unavailable here).
- Key-level drag latency (code path preserved via `levelDragRef.current`, but no timing measurement produced).
- Chart instance remount frequency.
- Idle CPU usage.
- Main-thread long tasks.

NO SYNTHETIC CLAIMS: We did not run a synthetic benchmark and report "60 FPS".
The crosshair bottleneck (React state update on every `pointermove`) has been removed by using a ref.
Native measurement is required to confirm the full terminal feels immediate.
