# Beta 0.1.5 Repair Pass B (written) — VMOM V2 added

- Added `src/components/charts/vmomV2.ts`: two-window sustained trend (fast/slow sliding averages), persistence requirement, classifies BUILDING/STABLE/FADING/INSUFFICIENT, never rewrites history, keeps forming/projection separate. Defaults: fast=8, slow=20, threshold 12%, persist 2 bars, minBars 20.
- TS clean. Charts tests pass (19 files, 465 passed).
- Full suite running in background.

Next (after full suite): Pass C fullscreen diagnostics already added; Pass D editable paper stop loss; Pass E polish. Keep all changes minimal and additive.

Status written to report files. No commit/push.