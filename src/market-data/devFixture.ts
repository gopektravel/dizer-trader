/**
 * Paper Party — deterministic DEV-ONLY market-data fixture (Mission: native integration).
 *
 * WHY THIS EXISTS. The D1/D2 UI fixes are proven, but the ARM → Radar → PaperExecutionEngine
 * path cannot be evidenced against live providers in this environment: backfills time out,
 * symbols resolve with no bars, and the engine only evaluates armed levels against REAL
 * normalized bars + quotes. A screenshot of an empty chart proves nothing about the engine.
 *
 * WHAT IT IS. A tiny deterministic 1-minute series + quote for ONE synthetic symbol (`FIXT`),
 * injected straight into the manager's normalized buffers. No provider, no routing change,
 * no subscription, no broker, no persistence. Every other symbol reads exactly what it read
 * before — the injection touches one map key and nothing else.
 *
 * ISOLATION CONTRACT (do not weaken):
 *  - DEV builds only (`import.meta.env.DEV`), AND explicitly requested via `?fixture=1`
 *    or `localStorage["dizer.dev-fixture"] === "1"`. A normal reload of the saved workspace
 *    never enables it.
 *  - Symbol `FIXT` only. No other symbol's buffers are read or written.
 *  - No provider registered, no override pinned, no watched-set change. Live feeds keep
 *    flowing (or failing) exactly as before.
 *  - No orders. The engine path exercised here is the same paper `evaluate` the app already
 *    calls; the TradeZero adapter is untouched and has no order path.
 */

import type { CandleBar, Level1Quote } from '../types/marketData';

/** The single synthetic symbol. Valid per `isValidSymbol`, tracked nowhere by default. */
export const DEV_FIXTURE_SYMBOL = 'FIXT';

/** Distinct source tag so fixture rows are attributable in every log/buffer read. */
export const DEV_FIXTURE_SOURCE = 'DEV_FIXTURE';

/** localStorage opt-in (survives the reload the WebView needs to pick up the query flag). */
export const DEV_FIXTURE_STORAGE_KEY = 'dizer.dev-fixture';

/**
 * Is the deterministic fixture requested? Dev-only — the caller ALSO checks
 * `import.meta.env.DEV`, so a production build can never enable it even with the flag set.
 */
export function devFixtureRequested(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (new URLSearchParams(window.location.search).get('fixture') === '1') return true;
    return window.localStorage.getItem(DEV_FIXTURE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Minute-bucket the instant belongs to. */
function minuteFloor(ms: number): number {
  return Math.floor(ms / 60_000) * 60_000;
}

/**
 * Deterministic closed 1-minute bars for `FIXT`, oldest first.
 *
 *  - 30 bars ending at the last CLOSED minute, so `computePaperAtr` (needs period+1 = 15)
 *    always has headroom and Terminal's freshness guard (3 min) passes right after inject.
 *  - Gentle deterministic shape around $100 (sine + drift): non-zero ranges so ATR > 0,
 *    closes near the middle so no setup fires on its own — arming is what matters.
 *  - Baseline volume 5000 clears the volume classifier's liquidity floor.
 */
export function buildDevFixtureBars(nowMs: number, count = 30): CandleBar[] {
  const lastClosed = minuteFloor(nowMs - 60_000);
  const out: CandleBar[] = [];
  for (let i = 0; i < count; i += 1) {
    const timestamp = lastClosed - (count - 1 - i) * 60_000;
    const drift = Math.sin(i / 4) * 0.35 + i * 0.012;
    const open = 100 + drift;
    const close = 100 + Math.sin((i + 1) / 4) * 0.35 + (i + 1) * 0.012;
    out.push({
      symbol: DEV_FIXTURE_SYMBOL,
      timeframe: '1m',
      timestamp,
      open: Math.round(open * 100) / 100,
      high: Math.round((Math.max(open, close) + 0.09) * 100) / 100,
      low: Math.round((Math.min(open, close) - 0.09) * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 5000,
      source: DEV_FIXTURE_SOURCE,
      feed: 'CONSOLIDATED',
    });
  }
  return out;
}

/** Deterministic quote tracking the fixture's last close. */
export function buildDevFixtureQuote(price: number, nowMs: number): Level1Quote {
  const bid = Math.round((price - 0.01) * 100) / 100;
  const ask = Math.round((price + 0.01) * 100) / 100;
  return {
    symbol: DEV_FIXTURE_SYMBOL,
    bid,
    ask,
    bidSize: 100,
    askSize: 100,
    last: price,
    lastSize: 10,
    spread: 0.02,
    volumeToday: 150_000,
    dayHigh: Math.round((price + 0.6) * 100) / 100,
    dayLow: Math.round((price - 0.6) * 100) / 100,
    dayOpen: 100,
    previousClose: 100,
    changeAmount: Math.round((price - 100) * 100) / 100,
    changePercent: Math.round(((price - 100) / 100) * 10000) / 100,
    timestamp: nowMs,
    source: DEV_FIXTURE_SOURCE,
    feed: 'CONSOLIDATED',
  };
}
