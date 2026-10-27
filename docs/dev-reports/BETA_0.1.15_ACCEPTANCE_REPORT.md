# Beta 0.1.15 — Acceptance Report (paper-only)

**Date:** 2026-10-27 · **Branch:** `feature/human-workspace` · **Built from:** `a7bf173`
**Mode:** paper-only. No live orders. No strategy-rule changes except the two
founder-approved items below (§2). Everything else untouched.

## 1. Implemented changes (vs 0.1.14)

- **Approved +4R/ADD ordering** (`src/paper/engine.ts`): every successful ADD —
  signal-driven ADD/REENTRY, VWAP ADD/VWAP REENTRY, manual DOUBLE — resets
  `fourRTaken`/`tenRTaken`, re-establishes 75/25, and journals a `re-armed` note.
  The next successful +4R take flips the flags back on and the 50/50 rebalance runs
  again (one-shot per ADD cycle). Stale "FIRST profit-taking event" comments updated.
- **Floor Break:** NO code change. Added a lock assertion
  (`CLEAN_FLUSH_DEFINITION === 'UNDEFINED'`) that fails loudly if anyone quantifies it.
- **Historical replay in Scenario Lab:** incremental `OfflineSessionPlayer`
  (step/runAll/reset, identical determinism hash), new `ReplayLabPanel` (ARM & RESET,
  STEP/RUN ALL/PLAY/PAUSE, 1/5/20/60 bars-per-tick speed, live CandleChart progression,
  position + signal/event inspection, REPLAY labels), catalog entry `session-replay`.
- **Perf (carried from 0.1.14 work):** quote-tick `getIndicatorState` 13.1 → 1.29 ms
  (values/freshness cache split + overlay memo), identical outputs.

## 2. Test evidence

- New `addProfitMilestone.test.ts` (3/3): Order A (VWAP ADD → 4R → 50/50, take cites
  50/50); Order B double (4R → double ADD resets flags + 75/25 + `re-armed` reason →
  second 4R → 50/50, 18/19 split); Order B signal-driven (Floor BREAK ADD after 4R
  resets + 75/25).
- Lifecycle suite 12/12 (incl. the new CLEAN_FLUSH lock); replay suite 6/6 (stepped ==
  runAll hash, reset restarts); full Vitest **155 files / 2510 passed** (3 skipped);
  `tsc --noEmit` 0 errors; `cargo check` clean (pre-existing warnings only).
- Real-browser replay harness (`interaction-test/replay-lab.test.mjs`) 6/6 PASS:
  catalog mount, auto-arm at bar 0, 30-step chart progression, full 390-bar RUN ALL,
  event inspection, zero page errors.
- Tauri-interface validation with replay data on the 0.1.14 tree (debug build, FIXT
  fixture, fresh profile): ARM → engine capture naming the level with verdict
  rejections, Radar sync, full cleanup, profile pristine.

## 3. Production isolation (shipped `dist/`)

0 references to fixture flags / eval-capture hook / QA env vars; 0 `injectDevFixture`
calls. Release binary: no eval hook, no fixture flag (verified live). Live trading
coerced PAPER + read-only broker; L2/T&S confirmations double-locked off.

## 4. Release artifacts (0.1.15, verified-good CLI build)

| Artifact | Size | SHA-256 |
|---|---|---|
| `dizer-trader-0.1.15-a7bf173.exe` | 6,951,936 B, FileVersion **0.1.15** | `3D29FABA…857046` (full: `3D29FABA1FD4A727859753C5A5A7DBAB6B7A394C93F21170F33E3CA762857046`) |
| `Dizer Trader_0.1.15_x64-setup-a7bf173.exe` | 2,780,196 B | `7877E914…189ECED0` (full: `7877E91425945D4AB96F6142CBFF9BB432714E4AA8006CE14CA7057C189ECED0`) |

Archived under `artifacts/beta-0.1.15-a7bf173-20261027-1950/` (unique names).
Pre-existing 0.1.15 installer (2026-10-13, `0FDA3CB8…93EAA91D`) preserved in
`artifacts/pre-existing-2026-10-13/`; every older installer + 0.1.12–0.1.14 untouched.
Installer smoke: silent install → FileVersion **0.1.15** → launch `[PAPER]`,
`Responding=True`, served from `tauri.localhost` → silent uninstall removes dir. PASS.

**Build incident (honest):** the first two 0.1.15 compile attempts produced a suspect
binary (6,612,992 B) that loaded the dev URL — fallout from two competing compiles
fighting over the build lock. It was never shipped: suspect archives were deleted and
replaced with the verified clean-CLI-build copies above; the served-URL check
(`tauri.localhost`, not `localhost:1420`) is now part of the smoke test.

## 5. Preservation & safety

User data byte-identical: key-levels hash `6b9d3f19` (len 2886), last-symbol AAPL,
universe null, paper null, `.env` untouched. No live fills observed (market closed;
engine correctly idle everywhere, zero phantom fills). No live EOD observed (rule armed
by default + `eodEnforcement` + lifecycle EOD-with-position green).

## 6. Recommendation

**ACCEPT 0.1.15 as the paper-only release.** Both founder approvals are implemented and
pinned by regression tests; nothing else in the strategy changed. Remaining honest
limits: live fills / live EOD still unobserved (needs a 09:30–16:00 ET session on this
exact binary — no rebuild needed); Q2 (clean-flush) stays parked until separately
specified.
