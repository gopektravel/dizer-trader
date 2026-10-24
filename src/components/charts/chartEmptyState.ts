/**
 * Paper Party — chart empty/error state decision (UI-perfection pass)
 *
 * A chart pane with no candles used to say one of two words — `UNAVAILABLE` or
 * `NO DATA` — and nothing else. In the running app that meant a provider that had
 * thrown `feedEligibility is not defined` looked exactly like a provider that
 * simply had nothing to send, so the pane could not tell the user which.
 *
 * The distinction matters, so it is made here as a PURE function and unit-tested:
 *
 *   ERROR        the request FAILED. The provider told us why; we show it.
 *   UNAVAILABLE  no provider supplies this capability at all.
 *   NO DATA      a provider answered, and the answer was legitimately empty.
 *   LOADING      connected, nothing yet, nothing wrong.
 *   STALE        data was expected but has gone quiet.
 *
 * The pane NEVER invents a reason: `detail` is the provider's own message or note,
 * passed through verbatim. If there is no message, the detail is null and the pane
 * shows the word alone rather than guessing.
 */

import type { CapabilitySupply } from '../../types/marketData';

export type ChartStateTone = 'muted' | 'cyan' | 'red';

export interface ChartState {
  tone: ChartStateTone;
  text: string;
  /** The provider's own words, or null when it gave none. */
  detail: string | null;
}

/** Trim and collapse a provider message so it fits one line without lying. */
function oneLine(message: string | undefined | null): string | null {
  if (typeof message !== 'string') return null;
  const flat = message.replace(/\s+/g, ' ').trim();
  return flat === '' ? null : flat;
}

/** Human-readable name of the provider currently on the hook, if any. */
function supplierOf(supply: CapabilitySupply | null | undefined): string | null {
  const name = oneLine(supply?.supplier);
  return name === null ? null : name;
}

/**
 * Decide what an empty chart pane should say.
 *
 * Order matters: a real error outranks everything, because "the request failed" and
 * "there is genuinely nothing" are different problems with different fixes.
 */
export function chartEmptyState(
  symbol: string,
  loading: boolean,
  supply: CapabilitySupply | null | undefined
): ChartState {
  // Ticker entry lives in the workspace now (type on any chart, or Ctrl+K); a chart that
  // has nothing selected says what it is waiting for and points at that, not at a
  // top-bar input that no longer exists.
  if (symbol.trim() === '')
    return {
      tone: 'muted',
      text: 'WAITING FOR SYMBOL',
      detail: 'Type a ticker on any chart, or press Ctrl+K.',
    };

  const error = oneLine(supply?.errorMessage);
  if (error) return { tone: 'red', text: 'ERROR', detail: error };

  if (!supply || supply.quality === 'UNAVAILABLE') {
    const supplier = supplierOf(supply);
    return {
      tone: 'red',
      text: 'UNAVAILABLE',
      detail: supplier === null ? null : `${supplier} does not supply this capability.`,
    };
  }

  const supplier = supplierOf(supply);

  if (supply.stale) {
    return {
      tone: 'red',
      text: 'STALE',
      detail: oneLine(supply.note) ?? (supplier === null ? null : `No data from ${supplier} recently.`),
    };
  }

  // A completed fetch that returned nothing is an honest empty, not a failure.
  if (supply.emptyResolved) {
    return {
      tone: 'muted',
      text: 'NO DATA',
      detail: oneLine(supply.note) ?? (supplier === null ? null : `${supplier} has no ${symbol} data.`),
    };
  }

  if (loading) return { tone: 'cyan', text: 'LOADING…', detail: supplier === null ? null : `Waiting for ${supplier}…` };

  // Connected, not stale, nothing emptyResolved, and still no bars: the very first
  // paint before anything has been said. Do not accuse a provider of anything yet.
  return { tone: 'muted', text: 'NO DATA', detail: null };
}

/** The one-line reason shown beside LOADING…, or null when nothing useful is known. */
export function loadingDetail(supply: CapabilitySupply | null | undefined): string | null {
  const supplier = supplierOf(supply);
  return supplier === null ? null : `Waiting for ${supplier}…`;
}
