/**
 * Paper Party — lower-row proportions (pure constants, no imports)
 *
 * WHY THIS IS ITS OWN MODULE. These numbers are a DESIGN DECISION, not layout logic: they
 * say how the bottom row is weighted and nothing about how Dockview is driven. Keeping them
 * here means a test can assert the ratio without importing `defaultLayout.ts`, which drags
 * in the entire `dockview-react` module graph — a cost a pure arithmetic assertion has no
 * business paying.
 *
 * REBALANCED (audit Stage 4): the L2 and T&S panels were given an excessive horizontal
 * footprint (L2 45% / T&S 18%). They are now COMPACT (L2 30% / T&S 14%) so RADAR — the
 * watchlist the trader scans all session — gets the remaining room. The three shares are
 * fractions of the lower row and MUST sum to 1.
 */
export const LOWER_ROW_SHARES = Object.freeze({
  /** LEVEL 2 — compact depth surface. */
  depth: 0.3,
  /** TIME & SALES — a narrow companion tape, not a peer panel. */
  tape: 0.14,
  /** RADAR — the remainder, now the widest of the three. */
  watchlist: 0.56,
});

export type LowerRowPanel = keyof typeof LOWER_ROW_SHARES;
