/**
 * Paper Party — RADAR proximity QA FIXTURES (deterministic, not live data)
 *
 * PROXIMITY IS THE ONE THING IN THE RADAR THAT CANNOT BE SCREENSHOT FROM A LIVE FEED
 * while no provider is entitled: a real row shows its honest "no price" cell, which is
 * correct behaviour and useless as visual evidence that the five closeness bands are
 * distinguishable. This file exists so that evidence can be produced on demand.
 *
 * IT IS NOT A SECOND IMPLEMENTATION. The rows below are rendered by the same
 * `LevelProximity` component and the same CSS classes the live table uses; only the inputs
 * are fixed. If the two ever diverged, the screenshot would be worthless — which is
 * exactly why they share the component instead of duplicating markup.
 *
 * FIXTURE COVERAGE (each row exists to prove one band):
 *   AAPL  far from its armed level        (ATR basis, well outside the approaching band)
 *   MSFT  approaching                     (inside the approaching band)
 *   NVDA  very near                       (inside the very-near band)
 *   XYZ   exactly interacting             (price == level, so distance 0)
 *   TQQQ  TWO armed levels                (the nearest is chosen; the other is not lost)
 *   AMD   no ATR available                (honest percentage fallback, reported as such)
 *   TSLA  level exists, not armed         (NONE ARMED — the user's own decision, kept visible)
 *   META  no key level at all             (NO LEVELS — a different situation entirely)
 *
 * Reachable only with `?radar-fixtures=1` in dev; see `RadarPanel`.
 */

import React from 'react';
import {
  nearestArmedLevel,
  proximityTooltip,
  type ProximityLevelLike,
} from '../../universe/keyLevelProximity';
import { summarizeKeyLevels, type KeyLevelSummary } from '../../universe/keyLevels';

/** One fixture row: the levels, the current price and the ATR (if a real one is known). */
interface ProximityFixture {
  symbol: string;
  levels: ProximityLevelLike[];
  price: number | null;
  /** `null` means "no reliable ATR for this symbol" — not "zero volatility". */
  atr: number | null;
  /** What this row is here to prove; never shown as data. */
  expect: string;
}

function armed(symbol: string, id: string, price: number, direction: ProximityLevelLike['direction'], extra: Partial<ProximityLevelLike> = {}): ProximityLevelLike {
  return { id, symbol, price, direction, armed: true, enabled: true, ...extra };
}

const FIXTURES: ProximityFixture[] = [
  {
    symbol: 'AAPL',
    levels: [armed('AAPL', 'fx-aapl-1', 332.5, 'BOTH')],
    price: 341.2,
    atr: 2,
    expect: 'far',
  },
  {
    symbol: 'MSFT',
    levels: [armed('MSFT', 'fx-msft-1', 510, 'BOTH')],
    // 2.50 away on ATR 2 = 1.25 ATR, which sits inside the APPROACHING band (0.75-1.5).
    price: 512.5,
    atr: 2,
    expect: 'approaching',
  },
  {
    symbol: 'NVDA',
    levels: [armed('NVDA', 'fx-nvda-1', 188.2, 'SHORT')],
    // 0.10 away on ATR 1 = 0.10 ATR, inside the VERY NEAR band (0.05-0.25).
    price: 188.3,
    atr: 1,
    expect: 'very near',
  },
  {
    symbol: 'XYZ',
    levels: [armed('XYZ', 'fx-xyz-1', 50, 'LONG')],
    price: 50,
    atr: 1.5,
    expect: 'exactly interacting',
  },
  {
    symbol: 'TQQQ',
    levels: [
      armed('TQQQ', 'fx-tqqq-1', 512, 'LONG'),
      armed('TQQQ', 'fx-tqqq-2', 495, 'SHORT', { label: 'second armed level' }),
    ],
    price: 511,
    atr: 2,
    expect: 'two armed levels — nearest shown, both in tooltip',
  },
  {
    symbol: 'AMD',
    levels: [armed('AMD', 'fx-amd-1', 165, 'BOTH')],
    price: 160.5,
    atr: null,
    expect: 'no ATR — honest percentage fallback',
  },
  {
    symbol: 'TSLA',
    // A level EXISTS and the user chose not to arm it. That is a different situation from
    // having no level at all (META below), and the two are deliberately not collapsed.
    levels: [{ id: 'fx-tsla-1', symbol: 'TSLA', price: 250, direction: 'LONG', armed: false, enabled: true }],
    price: 245.4,
    atr: 6,
    expect: 'level exists, not armed — NONE ARMED',
  },
  {
    symbol: 'META',
    levels: [],
    price: 480.1,
    atr: 8,
    expect: 'no key level at all — NO LEVELS',
  },
];

/**
 * The table. Uses the live `.mon-table` / `.mon-row radar-row` classes and the live
 * `LevelProximity` cell so the rendering under review is the production rendering.
 */
export const RadarProximityGallery: React.FC = () => (
  <div className="mon-body radar-fixture-body">
    <div className="mon-error radar-fixture-note">
      QA FIXTURES — FIXED NUMBERS, NOT LIVE DATA (?radar-fixtures=1). Proximity is
      mathematical distance only: it is not a signal.
    </div>
    <div className="mon-table">
      <div className="mon-head radar-head" aria-hidden="true">
        <span className="mon-head-label">SYMBOL</span>
        <span className="mon-head-label mon-head-right">LAST</span>
        <span className="mon-head-label mon-head-range">DAY RANGE</span>
        <span className="mon-head-label">STATE</span>
        <span className="mon-head-label mon-head-level">LEVEL</span>
        <span className="mon-head-label mon-head-actions">TRACK</span>
      </div>
      {FIXTURES.map((fixture) => {
        const nearest = nearestArmedLevel(fixture.levels, fixture.price, fixture.atr);
        // The arming summary comes from the same pure helper the live table uses, so a
        // screenshot of this gallery evidences the production derivation too.
        const summary = summarizeKeyLevels(fixture.levels);
        return (
          <div
            className="mon-row radar-row radar-row-fixture"
            key={fixture.symbol}
            title={`${fixture.expect}\n${nearest.ok ? proximityTooltip(nearest.proximity, nearest.all) : (nearest.proximity.unavailableReason ?? '')}`}
          >
            <span className="mon-sym font-mono">{fixture.symbol}</span>
            <span className="radar-last font-mono">
              {fixture.price === null ? '—' : fixture.price.toFixed(2)}
            </span>
            <span className="radar-range radar-range-none">
              <span className="radar-range-none-label">FIXTURE</span>
            </span>
            <span className="mon-state mon-state-mon">TRACKED</span>
            {/* The PRODUCTION cell, with the production inputs. */}
            <LevelProximity nearest={nearest} summary={summary} />
            <span className="mon-actions radar-fixture-actions">
              <span className="radar-fixture-expect">{fixture.expect}</span>
            </span>
          </div>
        );
      })}
    </div>
  </div>
);

/**
 * THE PROXIMITY CELL — the compact presentation.
 *
 * TWO PIECES OF INFORMATION, both derived from the symbol's KEY LEVELS and from nothing
 * else:
 *
 *   1. THE ARMING SUMMARY — `NO LEVELS` / `NONE ARMED` / `N ARMED`, produced by
 *      `summarizeKeyLevels`. This is the ONLY way a ticker's arming is ever described. It
 *      is deliberately NOT the deprecated `TickerEntry.armed`: a ticker is TRACKED or NOT
 *      TRACKED, and it is its LEVELS that are armed.
 *   2. THE PROXIMITY DOT — permission + closeness of the nearest armed level.
 *
 * Deliberately tiny: the DIRECTION WORD (which is the thing a trader must never misread)
 * and one DOT whose SIZE as well as colour tracks closeness, so the ordering survives a
 * greyscale screenshot and does not rely on colour alone. Everything else — the level
 * price, the absolute distance, the percentage and the ATR multiple — is in the tooltip,
 * because printing it in the row would make the radar unreadable.
 *
 * No animation and no row-level highlight: this is a status readout, not an alert.
 */
export const LevelProximity: React.FC<{
  nearest: ReturnType<typeof nearestArmedLevel>;
  /** Optional: derived from the levels by the caller. Omitted means "not supplied". */
  summary?: KeyLevelSummary;
}> = ({ nearest, summary }) => {
  const armedCount = nearest.ok ? nearest.armedCount : 0;
  // `NONE ARMED` is deliberately distinct from `NO LEVELS`: "no levels exist" and "levels
  // exist and the user chose not to arm them" are different situations, and collapsing
  // them would hide the user's own decision.
  const label =
    summary?.label ?? (nearest.ok ? `${armedCount} ARMED` : nearest.reason === 'NO_ARMED_LEVEL' ? 'NONE ARMED' : 'NO LEVELS');

  if (!nearest.ok) {
    const title = nearest.proximity.unavailableReason ?? undefined;
    return (
      <span className="radar-level radar-level-none" title={title}>
        <span className="radar-level-sum">{label}</span>
        <span className="radar-level-second">
          <span className="radar-prox-dot radar-prox-dot-none" aria-hidden="true" />
        </span>
      </span>
    );
  }
  const { proximity, level, all } = nearest;
  return (
    <span
      className="radar-level"
      data-band={proximity.band}
      title={proximityTooltip(proximity, all)}
    >
      <span className="radar-level-sum">{label}</span>
      <span className="radar-level-second">
        <span className="radar-level-dir">{level.direction}</span>
        <span
          className="radar-prox-dot"
          data-band={proximity.band}
          aria-label={`${proximity.band.replace('_', ' ')} — ${proximity.absoluteDistance?.toFixed(2)} away`}
        />
        {all.length > 1 ? <span className="radar-level-count">{all.length}</span> : null}
      </span>
    </span>
  );
};