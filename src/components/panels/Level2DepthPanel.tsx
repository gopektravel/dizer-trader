/**
 * Paper Party — LEVEL 2 (DOM) panel (displayed-depth presentation pass)
 *
 * A paired order book built for a peripheral read. One row carries ONE bid level and ONE
 * ask level, best-first, so the inside market is the very first row:
 *
 *   BID     BID | ASK     ASK
 *    3,168  610.42 | 610.47    2,405
 *      850  610.41 | 610.48      900
 *
 * DATA PATH (unchanged): the panel renders ONLY the latest real `Level2Depth` snapshot
 * the manager holds for the SELECTED symbol. The supplying provider replaces that
 * snapshot wholesale on every delivery — this panel never merges snapshots, never
 * retains stale levels, and never derives a book from the Level 1 tape. The explicit
 * best-first sorts are present because provider order is not guaranteed; prices and
 * sizes are displayed exactly as normalized.
 *
 * NO TITLE BAR. There is no `LEVEL 2` label, no close control and no reserved header row:
 * the book starts at the very top of the pane. The one row above the levels is the
 * COLUMN row (SIZE / BID / ASK / ORD), which is content — and it is also where the
 * freshness age and the health dot live, so removing the header cost no failure
 * visibility without reserving a strip for it.
 *
 * IT IS A LIQUIDITY HEATMAP. The two questions a glance has to answer are "where are the
 * big bids?" and "where are the big asks?", so the encoding is split cleanly in two:
 *
 *   COLOUR   = WHICH SIDE. GREEN is the bid half, RED is the ask half. That is the whole
 *              meaning of the hue, and it is the SAME meaning the tape uses for "printed at
 *              the ask / at the bid", so the two panels never contradict each other.
 *
 *   GEOMETRY = HOW MUCH DISPLAYED LIQUIDITY. Each half owns a `.l2-fill` field whose
 *              HORIZONTAL SPAN is that level's share of its half on a logarithmic ladder
 *              (`depthIntensity.ts`) and whose OPACITY steps with how unusual the size is
 *              for the book currently on screen. A 100-share level is a subtle sliver; a
 *              20,000-share level is the dominant object on its side.
 *
 * PRICE IS NOT COLOUR. Prices are told apart by row position, alignment and tabular digits,
 * never by hue: two different prices on the same side look the SAME, because the colour is
 * answering "bid or ask", not "which price". A hue per price level made the ladder prettier
 * and the liquidity harder to see, which is the opposite of the job.
 *
 * RAW VALUES ARE NEVER ALTERED. `price`, `size`, `orderCount` and `venue` are printed
 * exactly as normalized; the field is a sibling layer that sits BEHIND them. A future
 * strategy or AI consumer reads those raw fields — never the display band.
 *
 * WHAT A BIG NUMBER IS NOT: a large displayed order is NOT support, NOT resistance, NOT
 * genuine buying and NOT genuine selling. It is displayed liquidity that can be
 * cancelled at any instant. The row tooltip says exactly that.
 */

import React, { useMemo } from 'react';
import type { CapabilitySupply, Level2Depth, Level2OrderBookEntry } from '../../types/marketData';
import { SupplyHealthDot } from './CapabilityPill';
import { PanelState } from './PanelState';
import { panelEmptyState } from './panelEmptyState';
import { groupCount } from './format';
import {
  DEPTH_BAND_CLASS,
  depthSizeTooltip,
  visibleDepthIntensity,
  visibleDepthScale,
  type DepthIntensity,
  type VisibleDepthScale,
} from './depthIntensity';

interface Level2DepthPanelProps {
  symbol: string;
  loading: boolean;
  depth: Level2Depth | null;
  supplyItem: CapabilitySupply | null;
}

/**
 * Levels per side kept on screen. A bounded DISPLAY window, not a data cap: this panel
 * never truncates what the provider delivered, it only decides how much of the visible
 * book it grades and draws.
 */
export const VISIBLE_DEPTH_LEVELS = 14;

/** Stable hook for the two fills' inline `--l2-w`; keeps the style object out of render churn. */
type FillStyle = React.CSSProperties & { '--l2-w': string };

export const Level2DepthPanel: React.FC<Level2DepthPanelProps> = ({
  symbol,
  loading,
  depth,
  supplyItem,
}) => {
  // Best-first sorts: bids descend from the best bid, asks ascend from the best ask.
  // Snapshots replace wholesale, so these arrays have no stale accumulation.
  const asks = useMemo<Level2OrderBookEntry[]>(
    () => (depth ? [...depth.asks].sort((a, b) => a.price - b.price).slice(0, VISIBLE_DEPTH_LEVELS) : []),
    [depth]
  );
  const bids = useMemo<Level2OrderBookEntry[]>(
    () => (depth ? [...depth.bids].sort((a, b) => b.price - a.price).slice(0, VISIBLE_DEPTH_LEVELS) : []),
    [depth]
  );

  // An ORD column appears ONLY when the feed genuinely supplied order counts; it is never
  // fabricated by this panel.
  const hasOrders = useMemo(
    () => asks.some((e) => e.orderCount !== undefined) || bids.some((e) => e.orderCount !== undefined),
    [asks, bids]
  );

  // ONE pass over the visible sizes per snapshot, shared by both halves so a bid and an
  // ask are always graded against the same book. No per-row pass, no layout measurement.
  const scale = useMemo<VisibleDepthScale>(
    () => visibleDepthScale([...bids.map((e) => e.size), ...asks.map((e) => e.size)]),
    [bids, asks]
  );

  // Pair levels by rank (bids[i] | asks[i]); a side with fewer levels simply leaves its
  // cells empty for the missing ranks.
  const rows = useMemo(() => {
    const n = Math.max(bids.length, asks.length);
    return Array.from({ length: n }, (_, i) => ({
      bid: bids[i] ?? null,
      ask: asks[i] ?? null,
    }));
  }, [bids, asks]);

  const bestBid = bids.length > 0 ? bids[0].price : null;
  const bestAsk = asks.length > 0 ? asks[0].price : null;
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
  const spread = bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;
  const supplier = supplyItem?.supplier ?? depth?.source ?? null;
  const hasLevels = depth !== null && (depth.asks.length > 0 || depth.bids.length > 0);

  const empty = panelEmptyState('book', {
    hasSymbol: symbol !== '',
    loading,
    // A delivered snapshot counts as "answered", even when it legitimately carries no
    // levels — that is a real answer from the feed, handled by the BOOK EMPTY branch
    // below rather than being confused with "still waiting".
    hasData: depth !== null || hasLevels,
    supplyItem,
  });

  // A snapshot that resolved with real levels on neither side is a genuine answer, not
  // a failure, so it is distinguished from "waiting" and from "unavailable".
  const bookEmpty = empty.state === 'NONE' && !hasLevels;

  return (
    <div className="panel l2-panel">
      <div className="l2-body">
        {empty.state !== 'NONE' ? (
          <PanelState tone={empty.tone} text={empty.text} detail={empty.detail} />
        ) : bookEmpty ? (
          <PanelState
            tone="muted"
            text="BOOK EMPTY"
            detail="The latest snapshot carries no displayed levels on either side."
          />
        ) : (
          <div className="l2-book">
            {/* Column labels AND the quiet health cluster: one row of real content, no
                reserved strip. Freshness is a trading fact (a stale book is worse than no
                book); the supplier name is one hover away. */}
            <div className={`l2-cols${hasOrders ? ' with-orders' : ''}`}>
              <span className="l2-cols-right">SIZE</span>
              <span className="l2-cols-right">BID</span>
              <span className="l2-cols-divider" aria-hidden="true" />
              <span>ASK</span>
              <span className="l2-cols-right">SIZE</span>
              {hasOrders ? (
                <span className="l2-cols-right" title="Order count as supplied by the venue">
                  ORD
                </span>
              ) : null}
              <span className="l2-cols-status">
                <span
                  className="l2-age"
                  title={supplier ? `Latest snapshot supplied by ${supplier}` : 'Supplier unknown'}
                >
                  {depth?.timestamp ? lastUpdateLabel(depth.timestamp) : ''}
                </span>
                <SupplyHealthDot
                  item={supplyItem}
                  detail={supplier ? `Supplier: ${supplier}` : undefined}
                />
              </span>
            </div>

            <div className="l2-rows">
              {rows.map((row, idx) => (
                <L2Row
                  key={idx}
                  bid={row.bid}
                  ask={row.ask}
                  scale={scale}
                  hasOrders={hasOrders}
                  best={idx === 0}
                />
              ))}
            </div>

            <div className="l2-mid">
              <span className="l2-mid-label">MID</span>
              <span className="l2-mid-price">{mid !== null ? formatPrice(mid) : '--'}</span>
              <span className="l2-mid-spread">
                {spread !== null ? `SPREAD ${spread.toFixed(spread < 1 ? 3 : 2)}` : ''}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

/**
 * ONE paired level. Memoized, and every derived number arrives as a prop, so a book
 * refresh that does not change a row's numbers does not re-render that row.
 *
 * Each half carries TWO independent pieces of information, and they are deliberately kept
 * in different channels so neither can be mistaken for the other:
 *
 *   `l2-fill-bid` / `l2-fill-ask`   WHICH SIDE   -> GREEN for the bid, RED for the ask
 *   the `band-N` class               HOW MUCH     -> the block's opacity
 *   the `--l2-w` custom property     HOW MUCH     -> the block's width
 *
 * The hue is fixed per SIDE and never varies with price or size, so a level's colour cannot
 * drift as the book refreshes and a big level is not "a different colour", it is the same
 * green or red with a much larger, much stronger field.
 */
const L2Row = React.memo<{
  bid: Level2OrderBookEntry | null;
  ask: Level2OrderBookEntry | null;
  scale: VisibleDepthScale;
  hasOrders: boolean;
  best: boolean;
}>(function L2Row({ bid, ask, scale, hasOrders, best }) {
  const bidIntensity = bid ? visibleDepthIntensity(bid.size, scale) : null;
  const askIntensity = ask ? visibleDepthIntensity(ask.size, scale) : null;

  // The ORD cell is deliberately the ASK's count when present and the BID's otherwise —
  // both raw, and the tooltip names which side the number came from. Nothing is summed,
  // averaged or invented.
  const orders = ask?.orderCount ?? bid?.orderCount;
  const ordersFrom = ask?.orderCount !== undefined ? 'ask' : bid?.orderCount !== undefined ? 'bid' : null;

  return (
    <div className={`l2-row${hasOrders ? ' with-orders' : ''}${best ? ' best' : ''}`}>
      <span
        className={`l2-fill l2-fill-bid${bidIntensity ? ` ${DEPTH_BAND_CLASS[bidIntensity.band]}` : ''}`}
        style={fillStyle(bidIntensity)}
        data-side="bid"
        data-band={bidIntensity ? bidIntensity.band : undefined}
        aria-hidden="true"
      />
      <span
        className={`l2-fill l2-fill-ask${askIntensity ? ` ${DEPTH_BAND_CLASS[askIntensity.band]}` : ''}`}
        style={fillStyle(askIntensity)}
        data-side="ask"
        data-band={askIntensity ? askIntensity.band : undefined}
        aria-hidden="true"
      />
      <span
        className="l2-size bid-side"
        title={bid ? levelTitle('Bid', bid, bidIntensity) : undefined}
      >
        {bid ? groupCount(bid.size) : ''}
      </span>
      <span
        className={`l2-price bid-side${best && bid ? ' l2-price-best' : ''}`}
        data-best={best && bid ? 'bid' : undefined}
      >
        {bid ? formatPrice(bid.price) : ''}
      </span>
      <span className="l2-divider" aria-hidden="true" />
      <span
        className={`l2-price ask-side${best && ask ? ' l2-price-best' : ''}`}
        data-best={best && ask ? 'ask' : undefined}
      >
        {ask ? formatPrice(ask.price) : ''}
      </span>
      <span
        className="l2-size ask-side"
        title={ask ? levelTitle('Ask', ask, askIntensity) : undefined}
      >
        {ask ? groupCount(ask.size) : ''}
      </span>
      {hasOrders ? (
        <span
          className="l2-orders"
          title={ordersFrom ? `Order count from the ${ordersFrom} side of this row` : undefined}
        >
          {orders !== undefined ? orders : '–'}
        </span>
      ) : null}
    </div>
  );
});

/**
 * Raw facts for a level, plus the honest caveat about what displayed size is not. The raw
 * `size`, `price`, `orderCount` and `venue` all stay one hover away even though the primary
 * view shows only PRICE, SIZE and the liquidity field.
 */
function levelTitle(
  side: 'Bid' | 'Ask',
  entry: Level2OrderBookEntry,
  intensity: DepthIntensity | null
): string {
  const facts = [`${groupCount(entry.size)} @ ${formatPrice(entry.price)}`];
  if (entry.orderCount !== undefined) facts.push(`${entry.orderCount} order(s)`);
  if (entry.exchange) facts.push(entry.exchange);
  const caveat =
    intensity !== null
      ? depthSizeTooltip(entry.size, intensity, groupCount, { side: side === 'Bid' ? 'bid' : 'ask' })
      : '';
  return `${facts.join(' · ')} — ${caveat}`;
}

/**
 * The depth field's inline hook: one unitless number that CSS multiplies into a percentage
 * of the field's own grid area, which is exactly one HALF of the row. Bids grow from the
 * outside-left edge inward, asks from the outside-right edge inward.
 */
function fillStyle(intensity: DepthIntensity | null): FillStyle | undefined {
  if (intensity === null || intensity.width <= 0) return undefined;
  return { '--l2-w': intensity.width.toFixed(4) };
}

function formatPrice(p: number): string {
  if (!Number.isFinite(p)) return '--';
  if (p >= 1000) return p.toFixed(0);
  if (p >= 100) return p.toFixed(2);
  return p.toFixed(3);
}

function lastUpdateLabel(ts: number): string {
  const ageSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (ageSec < 60) return `updated ${ageSec}s ago`;
  if (ageSec < 3600) return `updated ${Math.floor(ageSec / 60)}m ago`;
  return `updated ${Math.floor(ageSec / 3600)}h ago`;
}
