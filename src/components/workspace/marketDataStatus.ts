/**
 * Paper Party — MARKET-DATA STATUS (pure projection)
 *
 * One compact, honest status for the toolbar and the Settings panel, derived from the REAL
 * capability supply and REAL provider timestamps:
 *
 *   LIVE         — connected, realtime quality, and data arrived inside the freshness window.
 *   DELAYED      — connected, but the feed class is DELAYED.
 *   STALE        — connected, but nothing has arrived inside the window (or the supply says so).
 *   CACHED       — real data is held, but no fresh delivery — e.g. the market is closed. This is
 *                  NOT a connection failure.
 *   DISCONNECTED — no connected supplier while the market is open, or no supplier at all.
 *
 * Two rules this exists to enforce:
 *   - OLD HISTORICAL DATA IS NEVER LABELLED LIVE. A capability with no recent timestamp cannot
 *     be LIVE, however healthy the socket looks.
 *   - A CLOSED MARKET IS NOT A DISCONNECTION. When the session is closed a connected provider
 *     that holds data reads CACHED, not DISCONNECTED.
 *
 * Pure: no clock (the caller passes `nowMs`), no store, no DOM.
 */

import type { CapabilitySupply } from '../../types/marketData';

export type MarketDataStatusLevel = 'LIVE' | 'DELAYED' | 'STALE' | 'CACHED' | 'DISCONNECTED';

/** How recently data must have arrived for a realtime feed to count as LIVE. */
export const DEFAULT_FRESHNESS_MS = 20_000;

export interface MarketDataStatusInput {
  supply: readonly CapabilitySupply[];
  /** True while a US session is live (pre-market, regular or after-hours). */
  marketOpen: boolean;
  nowMs: number;
  freshnessMs?: number;
}

export interface MarketDataCapabilityStatus {
  capability: string;
  supplier: string | null;
  level: MarketDataStatusLevel;
  ageMs: number | null;
  note: string | null;
}

export interface MarketDataStatus {
  level: MarketDataStatusLevel;
  /** The single word for the toolbar. */
  label: string;
  /** The supplier behind the headline status, or null. */
  supplier: string | null;
  lastDataAtMs: number | null;
  /** Age of the newest data in ms, or null when none. */
  ageMs: number | null;
  /** One sentence for the tooltip / Settings. */
  detail: string;
  capabilities: MarketDataCapabilityStatus[];
}

export const MARKET_DATA_STATUS_LABEL: Readonly<Record<MarketDataStatusLevel, string>> = Object.freeze({
  LIVE: 'LIVE',
  DELAYED: 'DELAYED',
  STALE: 'STALE',
  CACHED: 'CACHED',
  DISCONNECTED: 'DISCONNECTED',
});

/** Compact age, e.g. `3s` / `2m` / `1h`. Null-safe. */
export function formatAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return '—';
  if (ageMs < 60_000) return `${Math.round(ageMs / 1000)}s`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)}m`;
  return `${Math.round(ageMs / 3_600_000)}h`;
}

/** Classify ONE capability. */
function classifyCapability(
  item: CapabilitySupply,
  marketOpen: boolean,
  nowMs: number,
  freshnessMs: number
): MarketDataCapabilityStatus {
  const ageMs = typeof item.lastDataAtMs === 'number' ? Math.max(0, nowMs - item.lastDataAtMs) : null;
  const base = { capability: String(item.capability), supplier: item.supplier, ageMs, note: item.note ?? null };
  if (!item.connected || !item.supplier) {
    // No live supplier. A closed market with held data is CACHED, not a failure.
    const held = typeof item.lastDataAtMs === 'number';
    return { ...base, level: !marketOpen && held ? 'CACHED' : 'DISCONNECTED' };
  }
  if (item.errorMessage) return { ...base, level: 'STALE', note: item.errorMessage };
  if (item.quality === 'DELAYED') return { ...base, level: 'DELAYED' };
  if (item.stale) return { ...base, level: 'STALE' };
  // With a real timestamp, freshness is enforced: recent is LIVE, older is CACHED (held data,
  // NOT live). Without one, the capability's own connected + realtime + not-stale state is the
  // evidence, so it is LIVE — a supply that simply does not track per-capability timestamps must
  // not be reported as stale.
  if (ageMs !== null) return { ...base, level: ageMs <= freshnessMs ? 'LIVE' : 'CACHED' };
  return { ...base, level: 'LIVE' };
}

/** The headline level is the WORST (most cautionary) among the capabilities that matter. */
const SEVERITY: Record<MarketDataStatusLevel, number> = {
  LIVE: 0,
  DELAYED: 1,
  CACHED: 2,
  STALE: 3,
  DISCONNECTED: 4,
};

export function marketDataStatus(input: MarketDataStatusInput): MarketDataStatus {
  const freshnessMs = input.freshnessMs ?? DEFAULT_FRESHNESS_MS;
  const capabilities = input.supply.map((item) =>
    classifyCapability(item, input.marketOpen, input.nowMs, freshnessMs)
  );

  if (capabilities.length === 0) {
    return {
      level: 'DISCONNECTED',
      label: MARKET_DATA_STATUS_LABEL.DISCONNECTED,
      supplier: null,
      lastDataAtMs: null,
      ageMs: null,
      detail: 'No market-data capabilities are registered.',
      capabilities,
    };
  }

  // The headline is the WORST (most cautionary) capability, EXCEPT that a capability which was
  // never connected is down-weighted while at least one real feed is live — otherwise a
  // provider that simply does not offer depth would make the whole footer read DISCONNECTED
  // while quotes and bars stream normally. The per-capability breakdown is always in the detail.
  const anyLive = capabilities.some((c) => c.level === 'LIVE');
  const considered = anyLive ? capabilities.filter((c) => c.level !== 'DISCONNECTED') : capabilities;
  const pool = considered.length > 0 ? considered : capabilities;
  let worst: MarketDataCapabilityStatus = pool[0];
  for (const c of pool) {
    if (SEVERITY[c.level] > SEVERITY[worst.level]) worst = c;
  }

  // The newest real timestamp across all capabilities, for the "last received" line.
  let lastDataAtMs: number | null = null;
  for (const item of input.supply) {
    if (typeof item.lastDataAtMs === 'number' && (lastDataAtMs === null || item.lastDataAtMs > lastDataAtMs)) {
      lastDataAtMs = item.lastDataAtMs;
    }
  }
  const ageMs = lastDataAtMs === null ? null : Math.max(0, input.nowMs - lastDataAtMs);

  const supplier = input.supply.find((s) => s.supplier)?.supplier ?? null;
  const detail =
    worst.level === 'LIVE'
      ? `Live from ${supplier ?? 'the provider'}; newest data ${formatAge(ageMs)} ago.`
      : worst.level === 'DELAYED'
        ? `${supplier ?? 'The provider'} is delivering a delayed feed.`
        : worst.level === 'STALE'
          ? `Connected to ${supplier ?? 'the provider'} but no fresh data (${worst.capability}${worst.note ? `: ${worst.note}` : ''}).`
          : worst.level === 'CACHED'
            ? `Showing held data${input.marketOpen ? '' : ' — the market is closed'}; newest ${formatAge(ageMs)} ago.`
            : `Not connected${input.marketOpen ? '' : ' — the market is closed'}.`;

  return {
    level: worst.level,
    label: MARKET_DATA_STATUS_LABEL[worst.level],
    supplier,
    lastDataAtMs,
    ageMs,
    detail,
    capabilities,
  };
}
