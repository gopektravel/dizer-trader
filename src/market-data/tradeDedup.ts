/**
 * Paper Party — provider trade de-duplication (pure, non-React)
 *
 * WHY: the manager buffers every print it receives and (before this) never dropped a repeat.
 * A provider that REPLAYS its recent tape on reconnect, or that resends a batch after a
 * subscription restart, would double-count those prints — in Time & Sales AND in the forming
 * 1-minute volume.
 *
 * WHAT IDENTITY IS RELIABLE:
 *  - Alpaca: `AlpacaTrade.tradeId` (the provider's own trade id).
 *  - Webull: `WebullTrade.tradeId`.
 *  - Moomoo/OpenD: NO trade id on the wire type, so identity is NOT reliable — and per the
 *    Stage-5 rule, events are PRESERVED rather than risk deleting legitimate volume. The
 *    deduper is simply not applied there.
 *
 * HOW IT DECIDES: a bounded set of RECENT ids per symbol. A print is admitted unless its id
 * was already seen within the window. Crucially, it NEVER treats "same price/size/timestamp"
 * as a duplicate — only a repeated PROVIDER ID is dropped, because two genuine trades can
 * legitimately share price, size and even a millisecond.
 *
 * TRADE-OFF (documented): the window is bounded, so a provider that RESETS its id space on
 * reconnect could have at most `capacity` early ids suppressed. Keeping the window small
 * bounds that risk while still catching the near-in-time replays that actually occur. Where a
 * provider has no id, nothing is ever suppressed.
 */

export interface TradeIdDeduper {
  /** True when this (symbol, id) should be EMITTED; false when it is a recent repeat. */
  admit(symbol: string, tradeId: number | null | undefined): boolean;
  /** Forget one symbol, or everything. Called on a full provider re-init. */
  reset(symbol?: string): void;
}

/** Default recent-id window per symbol. Large enough for a very busy second of a hot tape. */
export const DEFAULT_DEDUP_CAPACITY = 4_096;

export function createTradeIdDeduper(capacity: number = DEFAULT_DEDUP_CAPACITY): TradeIdDeduper {
  const cap = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : DEFAULT_DEDUP_CAPACITY;
  const seen = new Map<string, Set<number>>();

  return {
    admit(symbol, tradeId) {
      // No usable id -> identity is NOT reliable -> preserve the event.
      if (typeof tradeId !== 'number' || !Number.isFinite(tradeId)) return true;
      const key = symbol.trim().toUpperCase();
      let ids = seen.get(key);
      if (!ids) {
        ids = new Set<number>();
        seen.set(key, ids);
      }
      if (ids.has(tradeId)) return false;
      ids.add(tradeId);
      if (ids.size > cap) {
        // Evict the OLDEST id (Set preserves insertion order).
        const oldest = ids.values().next().value;
        if (oldest !== undefined) ids.delete(oldest);
      }
      return true;
    },
    reset(symbol) {
      if (symbol === undefined) {
        seen.clear();
        return;
      }
      seen.delete(symbol.trim().toUpperCase());
    },
  };
}
