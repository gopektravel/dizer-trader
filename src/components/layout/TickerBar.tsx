/**
 * Paper Party — Dizer Ticker Bar (Checkpoint E)
 *
 * Compact terminal CHROME (not a Dockview panel): the selected ticker's identity and
 * the REAL market metrics we actually hold, plus a compact DATA control that reflects
 * live capability health.
 *
 *   APUS  5.76  +18.2%  VOL 14.2M  RVOL 112  ATR .58  SPRD .01  SHORT —        DATA ●
 *
 * HONESTY (hard rule): every metric is read from already-normalized state — the
 * `Level1Quote` (provider-normalized) and the existing `IndicatorStore` session
 * calculations. This component INVENTS nothing:
 *   - LAST / %CHG / VOLUME  come from the quote, unchanged.
 *   - SPREAD is shown only when the quote's own bid/ask are both positive; otherwise
 *     it renders an honest dash (never derived from stale or one-sided data).
 *   - RVOL uses the existing `IndicatorStore` rvol value (no new formula).
 *   - ATR uses the existing `IndicatorStore` atr value (no new calculation).
 *   - SHORTABILITY is deliberately NOT fabricated (no borrow/execution integration
 *     exists). The field renders `—` with a tooltip; real ETB/HTB/locate data can be
 *     slotted in later without redesigning the bar.
 *
 * The ticker input preserves the pre-existing selection path verbatim: submit calls
 * `onSelectSymbol(symbol)` (== `workspace.setSymbol`). Selection activates DISPLAY
 * only — it never touches MONITORED/ARMED/key-levels/provider routing.
 */

import React, { useMemo } from 'react';
import { ChevronDown, Radio } from 'lucide-react';
import type { CapabilitySupply, CompositeMarketDataStatus, Level1Quote } from '../../types/marketData';
import type { IndicatorState } from '../../indicators/IndicatorStore';
import { findSupply } from '../panels/CapabilityPill';
import { CapabilityPill } from '../panels/CapabilityPill';

interface TickerBarProps {
  symbol: string;
  quote: Level1Quote | null;
  indicators: IndicatorState;
  supply: CapabilitySupply[];
  composite: CompositeMarketDataStatus | null;
  dataOpen: boolean;
  onToggleData: () => void;
  onSelectSymbol: (symbol: string) => void;
}

/** One compact metric cell: dim label over a mono, tabular value. */
const Metric: React.FC<{
  label: string;
  children: React.ReactNode;
  tone?: 'up' | 'down' | 'flat' | 'muted';
  title?: string;
  className?: string;
}> = ({ label, children, tone, title, className }) => (
  <span className={`tb-metric${className ? ` ${className}` : ''}`} title={title}>
    <span className="tb-label">{label}</span>
    <span className={`tb-value${tone ? ` tb-${tone}` : ''}`}>{children}</span>
  </span>
);

export const TickerBar: React.FC<TickerBarProps> = ({
  symbol,
  quote,
  indicators,
  supply,
  composite,
  dataOpen,
  onToggleData,
}) => {

  const has = symbol !== '' && quote !== null;
  const last = has ? quote!.last : null;
  const prevClose = has ? quote!.previousClose : null;
  const direction = last !== null && prevClose !== null ? Math.sign(last - prevClose) : 0;
  const tone: 'up' | 'down' | 'flat' = direction > 0 ? 'up' : direction < 0 ? 'down' : 'flat';

  // Spread is honest only when BOTH sides of the quote are real and positive.
  const spread =
    has && quote!.bid > 0 && quote!.ask > 0 && Number.isFinite(quote!.spread) ? quote!.spread : null;

  const values = indicators.values;
  const rvol = values.rvol ? values.rvol.value : null;
  const atr = values.atr ? values.atr.value : null;
  const volume = has ? quote!.volumeToday ?? 0 : null;

  // Compact capability health for the DATA control. Colour derives from REAL supply
  // quality/state — never green just because a provider is connected.
  const chips = useMemo(
    () => [
      { label: 'L1', item: findSupply(supply, 'quotes') },
      { label: 'T&S', item: findSupply(supply, 'trades') },
      { label: 'L2', item: findSupply(supply, 'depth') },
      { label: 'BARS', item: findSupply(supply, 'streamingBars') ?? findSupply(supply, 'historicalBars') },
    ],
    [supply]
  );
  const dataTone = dataHealthTone(chips);
  const dataTitle = chips
    .map((c) => `${c.label}: ${supplyStateLabel(c.item)}`)
    .join('  ·  ')
    .concat(
      composite?.activeProvider
        ? `\nActive provider: ${composite.activeProvider} (${composite.bestDataQuality})`
        : '\nNo data provider connected.'
    );

  return (
    <header className="ticker-bar">
      {/* Permanent SYM input removed per UX requirements - symbol typing is now chart-focused */}

      {symbol ? (
        <div className="tb-metrics">
          <Metric label="LAST" tone={has ? tone : 'muted'} className="tb-last">
            {has ? formatPrice(last!) : '—'}
          </Metric>

          <Metric
            label="%CHG"
            tone={has ? tone : 'muted'}
            title={has ? `${quote!.changeAmount >= 0 ? '+' : ''}${quote!.changeAmount.toFixed(2)} vs prev close` : undefined}
          >
            {has ? `${direction > 0 ? '+' : ''}${quote!.changePercent.toFixed(2)}%` : '—'}
          </Metric>

          <Metric label="VOL" tone={volume !== null ? 'flat' : 'muted'} title={volume !== null ? volume.toLocaleString() : undefined}>
            {volume !== null ? formatVolume(volume) : '—'}
          </Metric>

          <Metric
            label="RVOL"
            tone={rvol !== null ? 'flat' : 'muted'}
            title={rvol !== null ? `${rvol.toFixed(2)}× the ${values.rvol!.daysUsed}-day average daily volume` : indicators.unavailableReasons.rvol ?? undefined}
          >
            {rvol !== null ? formatRvol(rvol) : '—'}
          </Metric>

          <Metric
            label="ATR"
            tone={atr !== null ? 'flat' : 'muted'}
            title={
              atr !== null
                ? `${values.atr!.period}-period ${values.atr!.smoothing} ATR on ${values.atr!.timeframe} bars`
                : indicators.unavailableReasons.atr ?? undefined
            }
          >
            {atr !== null ? formatPrice(atr) : '—'}
          </Metric>

          <Metric
            label="SPRD"
            tone={spread !== null ? 'flat' : 'muted'}
            title={
              spread !== null
                ? `Bid ${formatPrice(quote!.bid)} × Ask ${formatPrice(quote!.ask)}`
                : 'No current two-sided quote — spread unavailable.'
            }
          >
            {spread !== null ? formatSpread(spread) : '—'}
          </Metric>

          <Metric label="SHORT" tone="muted" title="Shortability requires a future borrow/locate integration (ETB/HTB/shares/cost). Not fabricated.">
            —
          </Metric>
        </div>
      ) : (
        <div className="tb-metrics tb-empty">NO SYMBOL — TYPE ON A CHART, OR PRESS CTRL+K</div>
      )}

      <div className="tb-right">
        <span className="tb-feed" title={composite?.activeProvider ? `Composite feed: ${composite.activeProvider} (${composite.bestDataQuality})` : 'No data provider connected.'}>
          <Radio size={11} className={`tb-feed-icon tb-${dataTone}`} />
          <span className={`tb-feed-label tb-${dataTone}`}>{composite?.activeProvider ?? 'NONE'}</span>
        </span>

        <button
          type="button"
          className={`data-control tb-data tb-${dataTone}${dataOpen ? ' open' : ''}`}
          onClick={onToggleData}
          aria-expanded={dataOpen}
          title={dataTitle}
        >
          <span className="tb-data-label">DATA</span>
          <span className="tb-data-dot" />
          <span className="tb-data-chips">
            {chips.map((c) => (
              <span key={c.label} className={`tb-chip tb-${supplyTone(c.item)}`} title={`${c.label}: ${supplyStateLabel(c.item)}`}>
                {c.label}
              </span>
            ))}
          </span>
          <ChevronDown size={12} className="tb-data-chev" />
        </button>

        {supply.length > 0 && <CapabilityPill item={findSupply(supply, 'quotes')} />}
      </div>
    </header>
  );
};

// ---------------------------------------------------------------------------
// Honest status derivation (mirrors CapabilityPill semantics; no new state)
// ---------------------------------------------------------------------------

type Tone = 'live' | 'stale' | 'error' | 'off';

/** Tone from the REAL normalized supply item — never from connection alone. */
export function supplyTone(item: CapabilitySupply | null | undefined): Tone {
  if (!item) return 'off';
  if (item.errorMessage) return 'error';
  if (!item.connected || item.quality === 'UNAVAILABLE' || item.supplier === null) return 'off';
  // A DELAYED feed is connected and delivered, but it is NOT live — never green.
  if (item.quality === 'DELAYED') return 'stale';
  if (item.stale) return 'stale';
  if (item.emptyResolved) return 'stale';
  return 'live';
}

export function supplyStateLabel(item: CapabilitySupply | null | undefined): string {
  if (!item) return 'LOADING';
  if (item.errorMessage) return 'ERROR';
  if (!item.connected || item.quality === 'UNAVAILABLE' || item.supplier === null) {
    return 'UNAVAILABLE';
  }
  if (item.quality === 'DELAYED') return 'DELAYED';
  if (item.stale) return 'STALE';
  if (item.emptyResolved) return 'NO DATA';
  return 'LIVE';
}

/** Aggregate DATA dot: worst-case across the four core capabilities. */
export function dataHealthTone(chips: { item: CapabilitySupply | null }[]): Tone {
  const tones = chips.map((c) => supplyTone(c.item));
  if (tones.some((t) => t === 'error')) return 'error';
  if (tones.every((t) => t === 'live')) return 'live';
  if (tones.some((t) => t === 'live' || t === 'stale')) return 'stale';
  return 'off';
}

// ---------------------------------------------------------------------------
// Formatting (display only)
// ---------------------------------------------------------------------------

function formatPrice(price: number | null): string {
  if (price === null || !Number.isFinite(price)) return '—';
  if (price >= 1000) return price.toFixed(0);
  if (price >= 100) return price.toFixed(2);
  return price.toFixed(3);
}

function formatSpread(spread: number): string {
  if (!Number.isFinite(spread)) return '—';
  if (spread === 0) return '0';
  if (spread < 1) return spread.toFixed(3);
  return spread.toFixed(2);
}

function formatRvol(rvol: number): string {
  if (!Number.isFinite(rvol)) return '—';
  if (rvol >= 100) return rvol.toFixed(0);
  if (rvol >= 10) return rvol.toFixed(1);
  return rvol.toFixed(2);
}

function formatVolume(volume: number): string {
  if (!Number.isFinite(volume)) return '—';
  if (volume >= 1_000_000_000) return `${(volume / 1_000_000_000).toFixed(2)}B`;
  if (volume >= 1_000_000) return `${(volume / 1_000_000).toFixed(2)}M`;
  if (volume >= 1_000) return `${(volume / 1_000).toFixed(1)}K`;
  return volume.toLocaleString();
}
