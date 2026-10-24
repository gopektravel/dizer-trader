# Beta 0.1.5 Repair Pass A (continued) — Fullscreen diagnosis plan

Permission present: `core:window:allow-set-fullscreen` in default capabilities. Hook uses lazy import, catches errors, logs via rtLog. Still fails natively per user.

Add dev diagnostics (dev-only) to `fullscreen.ts` in both apply() and toggle paths:
- log attempt with action and requested state
- log success with reported state after call
- log failure with error string (never swallowed)

Also log when F11 fires. Keep nonintrusive. If still permission denied in packaged app, we need to inspect tauri.conf.json and any other capability files; but only default exists.

Next: add diagnostics to fullscreen.ts, verify TS, then Pass B (VMOM V2).