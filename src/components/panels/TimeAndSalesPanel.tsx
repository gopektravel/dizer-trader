/**
 * Paper Party — TIME & SALES panel (narrow tape, price / size / colour)
 *
 * A momentum-trading tape, and deliberately the SMALLEST of the three bottom panels. It is a
 * companion to the depth ladder beside it, not a peer of it: a narrow vertical strip where
 * the eye checks "did that burst at the ask or at the bid" without leaving the book.
 *
 * Every row is ONE real normalized trade print served from the manager's bounded buffer
 * (`getTradePrints`, cap 400/symbol); this panel renders the newest `VISIBLE_PRINTS` (300)
 * of that buffer. Nothing is synthesized from quotes and no print is dropped silently:
 * prints exit only by sliding out of the 300-row window.
 *
 * NO TITLE BAR. No `T&S` label, no close control and no reserved header row: the tape
 * begins at the very top of the pane. The one row above the prints is the three-track
 * COLUMN row (PRICE / SIZE + count / pace / health), which is content — so removing the
 * header cost no failure visibility without reserving a strip for it.
 *
 * TWO VISIBLE FIELDS. PRICE is primary and leftmost; SIZE is secondary. That is the whole
 * primary view, and the narrow width is the consequence rather than the goal: a tape that
 * spends 40% of its width on a millisecond clock, a venue acronym and a two-letter `AT`
 * label cannot be scanned, and a tape you cannot scan cannot show you a burst.
 *
 * NOTHING WAS DISCARDED. Timestamp, venue, condition, provider direction, the tick against
 * the previous print and the full quote-relative classification are all still captured, on
 * every row, in the tooltip — which is where facts that matter once a session belong.
 *
 * COLOUR IS EXECUTION CONTEXT AND IS FACTUAL (hard rule, unchanged). A print at or near the
 * ask wears GREEN, a print at or near the bid wears RED, and a print between the quotes — or
 * one with no contemporaneous quote to compare against — wears NOTHING. There is no BUYER,
 * no SELLER and no AGGRESSIVE vocabulary anywhere in this panel (`FORBIDDEN_PRINT_LABELS`):
 * these are executions classified relative to the quote we held, and a print carries no
 * evidence about who traded.
 *
 * GREEN AND RED ARE RESERVED FOR THE TAPE. The depth ladder beside it groups price levels
 * in amber / cyan / blue / pink / violet and never uses either colour, because one colour
 * channel must mean one thing.
 *
 * CONSEQUENTLY THE TICK DIRECTION DOES NOT TINT THE ROW. It used to paint the price
 * green/red versus the immediately older print, which borrowed the same two colours for a
 * DIFFERENT fact and produced flatly contradictory rows (a print at the bid that happened
 * to tick up was red and green at once). The tick is still a real fact and is still shown —
 * in the row tooltip — it simply no longer competes with the quote-relative side.
 *
 * BURSTS ARE VISIBLE WITHOUT A SIGNAL. A run of prints classified the same way tints the
 * whole row in that side's colour, so consecutive green or consecutive red prints stack into
 * a stripe the eye catches peripherally. There is NO rolling buy/sell count, imbalance
 * score or verdict, because a computed "buy pressure" figure is exactly the kind of derived
 * trading signal this panel is not allowed to invent.
 *
 * LARGE PRINTS BECOME BLOCKS, NOT TALL ROWS. Magnitude is carried by AREA and WEIGHT: a
 * block behind PRICE and SIZE whose span follows the print's share of the visible window
 * (`depthIntensity.ts`), plus an absolute size tier (`printMetrics.ts`) that deepens the
 * block, thickens the digits and strengthens the row wash. Row HEIGHT never changes, so
 * emphasis cannot cost density. A neutral print never gets a colour at any size — it only
 * gets stronger SIZE emphasis.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CapabilitySupply, Level1Quote, MarketDataTrade } from '../../types/marketData';
import { SupplyHealthDot } from './CapabilityPill';
import { PanelState } from './PanelState';
import { panelEmptyState } from './panelEmptyState';
import { groupCount } from './format';
import {
  DEPTH_BAND_CLASS,
  visibleDepthIntensity,
  visibleDepthScale,
  type DepthIntensity,
  type VisibleDepthScale,
} from './depthIntensity';
import {
  LARGE_PRINT_THRESHOLDS,
  PRINT_TIER_LABEL,
  QUOTE_SIDE_LABEL,
  classifyPrintSide,
  printTier,
  printTierHint,
  type QuoteSideResult,
} from './printMetrics';
import {
  analyzeTapeSignificance,
  SIGNIFICANCE_PRESETS,
  type PrintSignificance,
  type SignificanceSensitivity,
} from './printSignificance';
import { resolveTapePreferences, saveTapePreferences, type TapeMode } from './tapePreferences';
import { recordTsRendered } from '../../market-data/tsPipelineAudit';

interface TimeAndSalesPanelProps {
  symbol: string;
  loading: boolean;
  trades: MarketDataTrade[];
  /** Monitoring-grade prints (single-exchange feeds like IEX) when canonical trades are empty. Optional for backward compat. */
  monitoringPrints?: MarketDataTrade[];
  supplyItem: CapabilitySupply | null;
  /**
   * The latest REAL L1 quote for the displayed symbol. Used ONLY to place each print
   * relative to bid/ask. When it is absent the tape is fully functional; every print is
   * simply classified indeterminate.
   */
  quote: Level1Quote | null;
  /** True only when the shared ET session classifier says the market is closed. */
  marketClosed?: boolean;
}

/** Bounded visible window over the manager's 400-print buffer (documented bound). */
const VISIBLE_PRINTS = 300;

/** Pace readout window: prints counted over the trailing N seconds. */
const PACE_WINDOW_MS = 10_000;

export const TimeAndSalesPanel: React.FC<TimeAndSalesPanelProps> = ({
  symbol,
  loading,
  trades,
  monitoringPrints = [],
  supplyItem,
  quote,
  marketClosed = false,
}) => {
  // When canonical trades are empty but monitoring prints exist (e.g., IEX-only feed),
  // render the monitoring prints with a clear label instead of showing an empty panel.
  const isMonitoringMode = trades.length === 0 && monitoringPrints.length > 0;
  const sourceTrades = isMonitoringMode ? monitoringPrints : trades;
  const rows = useMemo(() => (symbol ? sourceTrades.slice(-VISIBLE_PRINTS) : []), [symbol, sourceTrades]);
  // T&S audit, rendered stage: rows the panel painted. No-op unless enabled.
  useEffect(() => {
    recordTsRendered(rows.length);
  }, [rows.length]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [following, setFollowing] = useState(true);
  // Tape presentation controls, RESTORED from storage (presentation only).
  const [prefs] = useState(resolveTapePreferences);
  const [mode, setMode] = useState<TapeMode>(prefs.mode);
  const [sensitivity, setSensitivity] = useState<SignificanceSensitivity>(prefs.sensitivity);
  // PAUSE stops auto-scrolling only; prints keep arriving and the buffer keeps filling.
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    saveTapePreferences({ mode, sensitivity });
  }, [mode, sensitivity]);
  // Bumped once a second so the "pace" readout stays live without the tape re-rendering
  // on every tick: it reads only the newest print's timestamp.
  const [, setClockTick] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setClockTick((t) => t + 1), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  // Stick to the live tail while following (and not paused).
  useEffect(() => {
    const el = bodyRef.current;
    if (el && following && !paused) el.scrollTop = el.scrollHeight;
  }, [rows, following, paused]);

  const onScroll = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    const atTail = el.scrollHeight - el.scrollTop - el.clientHeight <= 4;
    setFollowing((prev) => (prev === atTail ? prev : atTail));
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setFollowing(true);
  }, []);

  // Quote-relative side, computed once per render for the whole visible window.
  const sides = useMemo(() => rows.map((trade) => classifyPrintSide(trade, quote)), [rows, quote]);

  // SIGNIFICANCE — computed over the WHOLE visible window (oldest first) so the adaptive
  // percentile sees the tape's real distribution, then aligned by index.
  const significance = useMemo(
    () => analyzeTapeSignificance(rows, sides.map((s) => s.side), SIGNIFICANCE_PRESETS[sensitivity]),
    [rows, sides, sensitivity]
  );

  // Which rows to render. ALL (default) keeps every print and highlights selectively;
  // SIGNIFICANT drops the ordinary rows.
  const visible = useMemo(() => {
    if (mode === 'ALL') return rows.map((trade, idx) => ({ trade, idx }));
    return rows.map((trade, idx) => ({ trade, idx })).filter(({ idx }) => significance[idx]?.level !== 'NORMAL');
  }, [rows, significance, mode]);

  const notableCount = useMemo(
    () => significance.filter((r) => r.level !== 'NORMAL').length,
    [significance]
  );

  // ONE pass over the visible tape's sizes, shared by every row. Cheap arithmetic per row,
  // no per-row scan of the window and no layout measurement.
  const scale = useMemo<VisibleDepthScale>(
    () => visibleDepthScale(rows.map((trade) => trade.size)),
    [rows]
  );

  const supplier = supplyItem?.supplier ?? null;
  const empty = panelEmptyState('prints', {
    hasSymbol: symbol !== '',
    // A connected prints feed cannot deliver executions while the market is closed.
    // Calling that situation LOADING forever is false; the contextual state below wins.
    loading: loading && !marketClosed,
    hasData: rows.length > 0,
    supplyItem,
  });

  return (
    <div className="panel tns-panel">
      <div className="tns-body-wrap">
        <div className="tns-body" ref={bodyRef} onScroll={onScroll}>
          {marketClosed && rows.length === 0 && symbol !== '' ? (
            <PanelState
              tone="muted"
              text="MARKET CLOSED"
              detail="No live trade prints are expected while the US equity session is closed. Historical prints are not supplied."
            />
          ) : empty.state === 'NONE' ? (
            <div className="tns-table">
              {/* A three-track column row: PRICE, SIZE, then the count / pace / health
                  cluster that used to live in the title bar. It is content, not chrome —
                  the tape still starts at the very top of the pane. */}
              <div className="tns-cols">
                <span>PRICE</span>
                <span className="tns-right">SIZE</span>
                <span className="tns-cols-status">
                  {isMonitoringMode && (
                    <span className="tns-monitoring-badge" title="Single-exchange feed — not full-market data">
                      MONITORING (IEX)
                    </span>
                  )}
                  {rows.length > 0 ? (
                    <>
                      <span
                        className="tns-cnt"
                        title={isMonitoringMode
                          ? `Newest ${rows.length} of the monitoring 400-print buffer per symbol`
                          : `Newest ${rows.length} of the manager's 400-print buffer per symbol`}
                      >
                        {rows.length}
                      </span>
                      <PaceReadout rows={rows} />
                    </>
                  ) : null}
                  <SupplyHealthDot
                    item={supplyItem}
                    detail={supplier ? `Supplier: ${supplier}` : undefined}
                  />
                </span>
              </div>
              {/* TAPE CONTROLS — ALL prints (default, neutral) vs SIGNIFICANT only, and a
                  LOW/NORMAL/HIGH sensitivity. Compact, one row, part of the table header. */}
              <div className="tns-controls">
                <div className="tns-mode" role="group" aria-label="Tape mode">
                  <button
                    type="button"
                    className={`tns-mode-btn${mode === 'ALL' ? ' active' : ''}`}
                    onClick={() => setMode('ALL')}
                    title="Show every print; only significant ones are highlighted"
                  >
                    ALL
                  </button>
                  <button
                    type="button"
                    className={`tns-mode-btn${mode === 'SIGNIFICANT' ? ' active' : ''}`}
                    onClick={() => setMode('SIGNIFICANT')}
                    title="Show only significant prints and bursts"
                  >
                    SIG{notableCount > 0 ? ` ${notableCount}` : ''}
                  </button>
                </div>
                <div className="tns-controls-right">
                  <div className="tns-sens" role="group" aria-label="Significance sensitivity">
                    {(['LOW', 'NORMAL', 'HIGH'] as const).map((level) => (
                      <button
                        key={level}
                        type="button"
                        className={`tns-sens-btn${sensitivity === level ? ' active' : ''}`}
                        onClick={() => setSensitivity(level)}
                        title={`${level} sensitivity — burst at the p${SIGNIFICANCE_PRESETS[level].burstPercentile} of this tape's windows, size z ≥ ${SIGNIFICANCE_PRESETS[level].sizeZThreshold}`}
                      >
                        {level[0]}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className={`tns-pause-btn${paused ? ' active' : ''}`}
                    onClick={() => setPaused((p) => !p)}
                    title={paused ? 'Resume auto-scroll (prints keep arriving)' : 'Pause auto-scroll (prints keep arriving)'}
                  >
                    {paused ? 'PAUSED' : 'PAUSE'}
                  </button>
                </div>
              </div>
              {visible.length === 0 && mode === 'SIGNIFICANT' ? (
                <div className="tns-signone">NO SIGNIFICANT PRINTS IN THE VISIBLE WINDOW</div>
              ) : (
                visible.map(({ trade, idx }) => {
                  const older = idx > 0 ? rows[idx - 1] : null;
                  return (
                    <TapeRow
                      key={idx}
                      trade={trade}
                      olderPrice={older ? older.price : null}
                      side={sides[idx]}
                      significance={significance[idx]}
                      intensity={visibleDepthIntensity(trade.size, scale)}
                      newest={idx === rows.length - 1}
                    />
                  );
                })
              )}
            </div>
          ) : (
            <PanelState tone={empty.tone} text={empty.text} detail={empty.detail} />
          )}
        </div>
        {!following && rows.length > 0 ? (
          <button
            type="button"
            className="tns-live-chip"
            onClick={jumpToLatest}
            title="Return to the newest prints"
          >
            ▼ LATEST
          </button>
        ) : null}
      </div>
    </div>
  );
};

/**
 * Tape pace: how many prints landed in the trailing `PACE_WINDOW_MS`.
 *
 * Speed is a rate computed from REAL print timestamps only — no assumption about expected
 * activity and no threshold that would imply a trading judgement.
 */
const PaceReadout: React.FC<{ rows: MarketDataTrade[] }> = ({ rows }) => {
  const newest = rows.length > 0 ? rows[rows.length - 1].timestamp : Date.now();
  const cutoff = newest - PACE_WINDOW_MS;
  let count = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].timestamp < cutoff) break;
    count += 1;
  }
  const perSec = count / (PACE_WINDOW_MS / 1000);
  return (
    <span
      className="tns-pace"
      title={`${count} real print(s) in the last ${PACE_WINDOW_MS / 1000}s (to the newest print's own timestamp).`}
    >
      {perSec.toFixed(1)}/s
    </span>
  );
};

/** The depth block's inline hook: one unitless number CSS multiplies into a percentage. */
type BlockStyle = React.CSSProperties & { '--tns-w': string };

/**
 * ONE print, reduced to what a tape is actually for: a PRICE, a SIZE and a HIGHLIGHT.
 *
 * COLOUR COMES FROM SIGNIFICANCE, NOT FROM QUOTE SIDE. An ordinary print is NEUTRAL. Only a
 * `SIGNIFICANT` print (unusually large) or a `BURST` window (a fast same-side sequence) gets
 * a red/green emphasis, and a large print that classified `BETWEEN`/`INDETERMINATE` stays
 * NEUTRAL — it is emphasised in magnitude, never dressed in a direction it does not have.
 *
 * `tier-N` (absolute size) still widens/deepens the magnitude block and thickens the digits;
 * the significance level drives the HUE. Quote-side classification is still computed and
 * still shown in the tooltip — it is simply no longer painted onto the row.
 */
const TapeRow = React.memo<{
  trade: MarketDataTrade;
  /** Price of the immediately older print, or null for the oldest visible row. */
  olderPrice: number | null;
  side: QuoteSideResult;
  significance: PrintSignificance;
  intensity: DepthIntensity;
  newest: boolean;
}>(function TapeRow({ trade, olderPrice, side, significance, intensity, newest }) {
  const tier = printTier(trade.size);
  const sigClass = significance.level === 'NORMAL' ? 'sig-normal' : significance.level === 'BURST' ? 'sig-burst' : 'sig-significant';
  const toneClass = `tone-${significance.tone.toLowerCase()}`;

  // The tick is a real fact and it is still shown — it simply does not tint the row.
  const tickFact =
    olderPrice === null
      ? ''
      : trade.price === olderPrice
        ? 'Same price as the previous print.'
        : `${trade.price > olderPrice ? 'Above' : 'Below'} the previous print by ${formatPrice(Math.abs(trade.price - olderPrice))}.`;

  // Everything this print holds, hidden or not, in priority order. This is the record; the
  // two visible digits are a projection of it, not a replacement for it.
  const title = [
    `${formatTime(trade.timestamp)} · ${formatPrice(trade.price)} x ${groupCount(trade.size)}`,
    trade.exchange ? `Venue: ${trade.exchange}` : '',
    significance.reason,
    significance.burst !== 'NONE' ? `Window: ${significance.burst} · ${significance.windowPrints} prints` : '',
    side.detail ?? 'Print side indeterminate.',
    `Quote side (not a trade direction): ${QUOTE_SIDE_LABEL[side.side]}`,
    tickFact,
    printTierHint(tier, trade.size, LARGE_PRINT_THRESHOLDS),
    `${PRINT_TIER_LABEL[0]} tape scale: ${(intensity.ratio * 100).toFixed(0)}% of the largest visible print, ${intensity.multiple.toFixed(1)}x the typical visible print.`,
    exTitle(trade),
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <div
      className={`tns-row tier-${tier} ${sigClass} ${toneClass}${newest ? ' newest' : ''}`}
      data-side={side.side}
      data-tier={tier}
      data-significance={significance.level}
      data-burst={significance.burst}
      data-tone={significance.tone}
      title={title}
    >
      <span
        className={`tns-block ${DEPTH_BAND_CLASS[tier]}`}
        style={{ '--tns-w': intensity.width.toFixed(4) } as BlockStyle}
        aria-hidden="true"
      />
      <span className="tns-price">{formatPrice(trade.price)}</span>
      <span className={`tns-size${tier > 0 ? ` tns-size-tier${tier}` : ''}`}>
        {groupCount(trade.size)}
      </span>
    </div>
  );
});

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatPrice(p: number): string {
  if (!Number.isFinite(p)) return '--';
  if (p >= 1000) return p.toFixed(0);
  if (p >= 100) return p.toFixed(2);
  return p.toFixed(3);
}

function exTitle(trade: MarketDataTrade): string | undefined {
  const parts: string[] = [];
  if (trade.condition) parts.push(`Condition: ${trade.condition}`);
  if (trade.direction !== undefined && trade.direction !== null) {
    // Raw provider metadata is preserved VERBATIM and never translated into a
    // buyer/seller claim by the UI.
    parts.push(`Dir: ${trade.direction}`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
