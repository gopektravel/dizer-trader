# Beta 0.1.5 — summary (PASS A–B partial)

- Full suite green (1867/3). TS clean. Charts 465 passed.
- VMOM V2 added (sustained two-window + persistence). Classic preserved.
- Fullscreen diagnostics added.
- Volume dedup logic correct by design (no price/size/time dedup). No obvious code bug causing systemic undercount seen; need per-minute comparison with reference to be conclusive.
- Paper stop editor (P0) not present; engine/store have no updateStop method — needs careful addition with validation and history preservation. 
- Proceeding to implement stop editor and remaining P1 items cautiously.

No commit/push. No destructive ops.