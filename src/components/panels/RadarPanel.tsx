/**
 * Paper Party — RADAR panel (interface cleanup pass)
 *
 * RADAR answers ONE question: *what am I watching TODAY?* It is not a permanent
 * favourites system, so its membership is session-scoped to the current US trading date
 * (`src/universe/radarDay.ts`) and expires when that ET date rolls over.
 *
 * WHY THE UNIVERSE STORE IS NOT THE RADAR STORE: `dizer.ticker-universe.v1` also carries
 * `armed` (strategy configuration) and key levels, and un-monitoring an entry silently
 * DISARMS it. Expiring that store would destroy strategy configuration, so RADAR
 * membership lives under its own key and the universe is left untouched.
 *
 * The three underlying concepts are unchanged and still separate, because collapsing
 * CANONICAL TERMINOLOGY — this panel uses it exactly, with no third vocabulary:
 *
 *   TICKER    = TRACKED / NOT TRACKED
 *   KEY LEVEL = ARMED / DISARMED
 *
 * There is no ticker-level ARMED any more. This panel therefore shows exactly TWO states
 * per row, each derived from the correct field:
 *
 *   STATE  TRACKED / NOT TRACKED   from `TickerEntry.monitored` — a DATA decision:
 *         Dizer maintains the background market data required to monitor this symbol.
 *   LEVEL  NO LEVELS / NONE ARMED / `N ARMED`  from `summarizeKeyLevels(...)`, i.e. counted
 *         from `KeyLevel.armed` — the canonical automation permission.
 *
 * `TickerEntry.armed` is DEPRECATED legacy data (see its deprecation note in
 * `src/universe/types.ts`). It is preserved untouched and read by NOTHING here: no
 * checkbox writes it, no label prints it, and the row's STATE never reflects it. Presenting
 * it would be exactly the equivalence this panel must not create, because a ticker is not
 * something that gets armed — its levels are.
 *
 * The two vocabularies DO NOT CASCADE, in either direction, and this panel must not make
 * them cascade:
 *   - Tracking a ticker does NOT arm any of its levels.
 *   - Disarming every level does NOT untrack the ticker.
 * TRK is the only ticker control; arming happens on a key level.
 *
 * `+ ADD` ADDS THE CURRENTLY SELECTED SYMBOL. There is deliberately NO symbol input: the
 * top ticker bar owns global identity and RADAR follows it. ADD is disabled with no valid
 * selection and for a symbol already on the radar. ADD TRACKS (maintains background data);
 * it NEVER ARMS a level and never creates a fake one. Selecting a row is DISPLAY ONLY.
 *
 * DAY-RANGE POSITION: the RANGE BAR is the primary representation —
 *   ━━━━━━━━━━━━━━━━━●━━━━━━━━━
 * where the marker's position is derived ONLY from the already-normalized `Level1Quote`
 * fields `last` / `dayLow` / `dayHigh` (see `radarRange.ts`). When those fields are absent
 * the cell shows an honest unavailable marker and NEVER invents a range. The `LOD`/`HOD`
 * words are not printed (they competed with LAST); exact low/high/last are in the tooltip.
 *
 * ARMED KEY LEVEL / PROXIMITY (`src/universe/keyLevelProximity.ts`): next to the arming
 * summary, the LEVEL column carries a COMPACT proximity read of the NEAREST ARMED LEVEL —
 * the direction permission plus one dot whose size and colour track closeness. This is
 * MATHEMATICAL DISTANCE ONLY, never a signal: the band words in `keyLevelProximity.ts` are
 * presentation thresholds that no strategy engine may depend on, and the exact figures
 * (level, absolute distance, percentage, ATR multiple, and every other armed level) live
 * in the row tooltip.
 *
 * WHAT THE LEVEL COLUMN IS NOT:
 *   - NOT the deprecated ticker-level `ARMED` flag, which is never printed anywhere.
 *   - NOT a price alert, and not a row highlight. No animation, no flash.
 *   - NOT a strategy state: no setup and no position can be reported, because nothing in
 *     this build produces one.
 *
 * MONITORING IS NOT TIED TO THE DISPLAYED CHART: `nearestArmedLevelIn` reads the level
 * store, so every armed level on today's radar is measured on its own quote whether or not
 * its symbol is the one on screen. Selecting a row still only changes what is DISPLAYED.
 *
 * COLOUR DISCIPLINE: the range marker is neutral-toned, not green/red. "Where in today's
 * range" is a different question from "up or down", and colouring it green would duplicate
 * the %CHG already in the ticker bar while implying a direction the range does not
 * establish.
 *
 * STRATEGY ASSIGNMENT: still absent by design. There is no strategy registry in the
 * architecture yet, so the panel reports the activation state that genuinely exists.
 *
 * MARKET DATA BOUNDARY: this component owns NO subscriptions and no provider calls. It
 * reads the universe + radar-day + key-level stores and a pre-computed quote map supplied
 * from above.
 *
 * NO TITLE IN HERE: the panel NAME is printed once, by the Dockview tab above it. The only
 * thing in this header is `+ ADD`.
 */

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { TickerEntry } from '../../universe/types';
import type { TickerUniverseStore } from '../../universe/TickerUniverseStore';
import type { RadarDayStore } from '../../universe/radarDay';
import type { KeyLevel, KeyLevelStore, KeyLevelSummary } from '../../universe/keyLevels';
import { summarizeKeyLevels } from '../../universe/keyLevels';
import type { Level1Quote } from '../../types/marketData';
import {
  radarRange,
  rangePercent,
  rangeTone,
  rangeTooltip,
  type RadarRange,
} from './radarRange';
import { proximityTooltip } from '../../universe/keyLevelProximity';
import { RadarProximityGallery } from './RadarProximityGallery';
import {
  buildRadarRow,
  formatDistanceAbs,
  formatDistancePct,
} from './radarRowModel';
import { setupStateColor } from '../setupStateColor';
import { sizeEntry } from '../../paper/sizing';
import { radarProximityMap, type RadarProximity } from '../../universe/keyLevelProximity';
import { PaperTradingStore } from '../../paper/store';

interface RadarPanelProps {
  universe: TickerUniverseStore;
  /** Session-scoped membership for the CURRENT US trading date. */
  radar: RadarDayStore;
  keyLevels: KeyLevelStore;
  /** The workspace's active symbol; drives the subtle per-row selection marker. */
  selectedSymbol: string;
  /**
   * Latest REAL quote per universe symbol, read from the manager by the UI layer above.
   * A symbol with no quote here renders an honest unavailable range — the panel never
   * fetches one itself.
   */
  quotes: Readonly<Record<string, Level1Quote>>;
  /**
   * Per-symbol ATR, supplied only where a reliable one already exists.
   *
   * Today that is the DISPLAYED symbol's indicator value, which is a genuine limitation
   * and is surfaced honestly: every other armed level falls back to a percentage measure
   * and reports `basis: 'PERCENT'`. That is data availability, not coupling — nothing
   * about monitoring requires a chart, and a symbol whose ATR becomes known later simply
   * starts reporting an ATR distance with no other change.
   */
  atrBySymbol?: Readonly<Record<string, number | null>>;
  onSelect: (symbol: string) => void;
  /** Called to open/focus the Paper panel when a position row is clicked. */
  onOpenPaper?: () => void;
}

/** Context-menu action: disarm selected levels only. Never touches tracking or deletion. */
export function disarmRadarLevels(
  store: KeyLevelStore,
  symbol: string,
  levelIds: readonly string[]
): void {
  for (const levelId of levelIds) store.setKeyLevelArmed(symbol, levelId, false);
}

/**
 * TICKER STATE — the tracked / not-tracked distinction is now carried by the TRK control and the
 * row tooltip, and the STRATEGY status (ARMED / WAITING / NEAR LEVEL / …) is carried by the
 * STATUS column. The deprecated ticker-level `armed` flag is still never read anywhere.
 */

/** Compact money formatting, shared with the rest of the terminal. */
function formatPrice(price: number): string {
  const str = price >= 1000 ? price.toFixed(0) : price.toFixed(2);
  return `$${str}`;
}

/** The summary for a symbol with no key levels at all. */
const EMPTY_LEVEL_SUMMARY: KeyLevelSummary = summarizeKeyLevels([]);

/**
 * Ticker-level summary for the row TOOLTIP: the arming picture counted from key levels,
 * plus the concrete levels. Nothing here reads the deprecated `TickerEntry.armed`.
 */
function levelSummary(levels: KeyLevel[], summary: KeyLevelSummary): string {
  const enabled = levels.filter((level) => level.enabled);
  const head =
    `${summary.totalLevels} LEVEL${summary.totalLevels === 1 ? '' : 'S'} · ` +
    `${summary.armedCount} ARMED · ${summary.monitoringCount} MONITORED`;
  if (enabled.length === 0) return head;
  const first = formatPrice(enabled[0].price);
  return `${head} · FIRST ${first}${enabled.length > 1 ? ` +${enabled.length - 1}` : ''}`;
}

/**
 * `+ ADD` DECISION (pure, exported so it is unit-tested without a DOM).
 *
 * The radar adds the CURRENTLY SELECTED symbol only, so the only two reasons to refuse
 * are "nothing valid is selected" and "it is already on today's radar".
 */
export type RadarAddDecision =
  | { ok: true; symbol: string }
  | { ok: false; reason: 'NO_SYMBOL' | 'ALREADY_ON_RADAR' };

export function radarAddDecision(
  selectedSymbol: string,
  radarSymbols: readonly string[]
): RadarAddDecision {
  const symbol = selectedSymbol.trim().toUpperCase();
  if (symbol.length === 0 || !/^[A-Z0-9.\-]{1,10}$/.test(symbol)) return { ok: false, reason: 'NO_SYMBOL' };
  if (radarSymbols.some((entry) => entry === symbol)) return { ok: false, reason: 'ALREADY_ON_RADAR' };
  return { ok: true, symbol };
}

/**
 * Apply `+ ADD` against the real stores.
 *
 *  - Adds the symbol to the UNIVERSE when it is not there (which makes it TRACKED —
 *    background data — and NOT armed: arming is always a separate, explicit action).
 *  - Re-lists a symbol that is already in the universe WITHOUT touching its flags, so
 *    adding back something tracked from a previous day cannot silently change config.
 *  - Never creates a duplicate radar entry.
 */
export function applyRadarAdd(
  universe: TickerUniverseStore,
  radar: RadarDayStore,
  selectedSymbol: string
): { ok: true; symbol: string } | { ok: false; reason: string } {
  const decision = radarAddDecision(selectedSymbol, radar.getSymbols());
  if (!decision.ok) return decision;
  if (!universe.hasTicker(decision.symbol)) {
    const created = universe.addTicker(decision.symbol);
    if (!created.ok) return created;
  }
  const listed = radar.add(decision.symbol);
  if (!listed.ok) return listed;
  return { ok: true, symbol: decision.symbol };
}

/**
 * REMOVE FROM RADAR (pure, exported so it is unit-tested without a DOM).
 *
 * A row is visible when the ticker is TRACKED (`TickerUniverseStore.monitored`) OR any of
 * its key levels is MONITORED. Removal therefore has to end BOTH, or the row simply stays:
 *
 *  1. END MONITORING — disarm every level. Under the store invariant `monitoring => armed`
 *     there is no other way to stop monitoring, and disarming NEVER deletes a level, so the
 *     trader's drawn price survives and can be re-armed later.
 *  2. DROP TODAY'S RADAR MEMBERSHIP — `radar.remove` accepts the symbol.
 *  3. UNTRACK THE TICKER — only when the universe actually holds it.
 *
 * An armed-only symbol (a chart-created level the trader never pressed `+ ADD` for) has NO
 * universe entry and was never on today's radar list, so both `removeTicker` and
 * `radar.remove` legitimately return NOT_FOUND for it. Those are NOT errors: treating them
 * as one is exactly what produced the old "SYMBOL NOT FOUND" while the row stayed visible.
 */
export function applyRadarRemove(
  universe: TickerUniverseStore,
  radar: RadarDayStore,
  keyLevels: KeyLevelStore,
  symbol: string
): { ok: true } | { ok: false; reason: string } {
  const sym = symbol.trim().toUpperCase();
  if (sym === '') return { ok: false, reason: 'INVALID_SYMBOL' };
  for (const level of keyLevels.getKeyLevels(sym)) {
    if (level.monitoring || level.armed) keyLevels.setKeyLevelArmed(sym, level.id, false);
  }
  radar.remove(sym); // NOT_FOUND is expected for armed-only rows and is ignored
  if (universe.hasTicker(sym)) {
    const removed = universe.removeTicker(sym);
    if (!removed.ok) return removed;
  }
  return { ok: true };
}

export const RadarPanel: React.FC<RadarPanelProps> = ({
  universe,
  radar,
  keyLevels,
  selectedSymbol,
  quotes,
  atrBySymbol,
  onSelect,
  onOpenPaper,
}) => {
  const [state, setState] = useState(() => universe.getSnapshot());
  const [radarState, setRadarState] = useState(() => radar.getSnapshot());
  // Separate subscription to the key-level store so the level column + tooltip stay live
  const [klVersion, setKlVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => universe.subscribe((next) => setState(next)), [universe]);
  useEffect(() => radar.subscribe((next) => setRadarState(next)), [radar]);
  useEffect(() => keyLevels.subscribe(() => setKlVersion((v) => v + 1)), [keyLevels]);

  // Paper trading store subscription for position data in radar
  const paperStore = PaperTradingStore.get();
  const paperSnapshot = useSyncExternalStore(
    paperStore.subscribe,
    paperStore.getSnapshot,
    paperStore.getSnapshot
  );

  // RADAR IS FOR TODAY (US trading date). The store reads the ET date on every snapshot,
  // so a stale list is already hidden; this commits the expiry and re-notifies when the
  // app is left open across the ET midnight boundary. Cheap: a no-op within the same day.
  useEffect(() => {
    const tick = () => radar.rolloverIfNewTradingDay();
    tick();
    const timer = window.setInterval(tick, 60_000);
    return () => window.clearInterval(timer);
  }, [radar]);

  const selected = selectedSymbol.trim().toUpperCase();
  const decision = radarAddDecision(selectedSymbol, radarState.symbols);
  const alreadyOnRadar = !decision.ok && decision.reason === 'ALREADY_ON_RADAR';

  // EFFECTIVE RADAR SYMBOLS = manual tracked ∪ symbols with armed levels.
  // A symbol with >=1 armed level MUST appear in Radar automatically.
  // A manually tracked symbol remains tracked after all levels are disarmed.
  const effectiveSymbols = useMemo(() => {
    const manual = state.tickers.filter((t) => t.monitored).map((t) => t.symbol);
    const armed = keyLevels.getMonitoringSymbols();
    return [...new Set([...manual, ...armed])];
  }, [state.tickers, keyLevels, klVersion]);

  // Resolve the effective set against the universe, but do NOT drop an armed-only symbol.
  // Chart-created levels legitimately exist before the user ever presses +ADD, so no
  // TickerEntry exists for them.  The transient NOT TRACKED row below is a view model only;
  // it is never persisted and therefore creates no second source of truth.
  const entries = useMemo(() => {
    const bySymbol = new Map(state.tickers.map((t) => [t.symbol, t]));
    return effectiveSymbols.map((symbol): TickerEntry =>
      bySymbol.get(symbol) ?? {
        symbol,
        monitored: false,
        armed: false,
        createdAt: 0,
        updatedAt: 0,
        keyLevels: [],
      }
    );
  }, [state.tickers, effectiveSymbols]);

  // ONE PASS for every armed level on today's radar, not one per row: the whole table's
  // proximity is a single deterministic map over the level store and the quote map, so a
  // price tick costs O(levels) once instead of once per row. Nothing in here depends on
  // `selectedSymbol`, which is what lets a level be monitored with no chart showing it.
  const proximity = useMemo(() => {
    const prices: Record<string, number | null> = {};
    for (const symbol of effectiveSymbols) {
      const last = quotes[symbol]?.last;
      prices[symbol] = typeof last === 'number' && Number.isFinite(last) && last > 0 ? last : null;
    }
    return radarProximityMap(effectiveSymbols, prices, {
      levels: keyLevels.getSnapshot().symbolLevels,
      atrBySymbol: atrBySymbol ?? {},
    });
  }, [effectiveSymbols, quotes, atrBySymbol, keyLevels, klVersion]);

  /**
   * Each symbol's key levels, read ONCE per render pass, and the arming summary counted
   * from them. `summarizeKeyLevels` is the only sanctioned way to describe a ticker's
   * arming, so a symbol can never be reported as armed on the strength of the deprecated
   * `TickerEntry.armed`.
   */
  const levelViews = useMemo(() => {
    const out = new Map<string, { levels: KeyLevel[]; summary: KeyLevelSummary; tooltip: string }>();
    for (const entry of entries) {
      const levels = keyLevels.getKeyLevels(entry.symbol);
      const summary = summarizeKeyLevels(levels);
      out.set(entry.symbol, { levels, summary, tooltip: levelSummary(levels, summary) });
    }
    return out;
    // `klVersion` is the store's change signal; `keyLevels` identity alone would not
    // recompute, since the snapshot object is stable between mutations.
  }, [entries, keyLevels, klVersion]);

  /** Ticker-level tooltip line, derived purely from that symbol's key levels. */
  const levelTooltip = (symbol: string): string => levelViews.get(symbol)?.tooltip ?? '0 LEVELS · 0 ARMED · 0 MONITORED';

  const handleAdd = () => {
    const result = applyRadarAdd(universe, radar, selectedSymbol);
    if (result.ok) {
      setError(null);
      return;
    }
    setError(result.reason === 'NO_SYMBOL' ? 'NO VALID SYMBOL SELECTED' : reasonText(result));
  };

  const handleRemove = (symbol: string) => {
    // Removal must drop the ticker from TODAY'S radar AND end monitoring of its levels, or
    // the row stays visible (see `applyRadarRemove`). Levels are never deleted, only disarmed,
    // and an armed-only symbol (no universe entry, never listed) is not an error.
    const result = applyRadarRemove(universe, radar, keyLevels, symbol);
    setError(result.ok ? null : reasonText(result));
  };

  // QA FIXTURES (?radar-fixtures=1, dev only). A live radar with no entitled provider shows
  // honest "no price" cells, which cannot evidence that the five proximity bands are
  // distinguishable; the gallery renders the SAME cell and the SAME CSS from fixed inputs.
  // It carries its own column row, so no title bar is added back here either.
  if (import.meta.env.DEV && fixturesRequested()) {
    return (
      <div className="mon-panel panel radar-panel">
        <RadarProximityGallery />
      </div>
    );
  }

  return (
    <div className="mon-panel panel radar-panel">
      <div className="mon-body">
        {error ? <div className="mon-error">{error}</div> : null}

        {/*
          PHASE 5 clarity: the chart's ACTIVE ticker is independent of this radar list.
          Removing a ticker from the radar never changes what the charts display (it only
          drops the tracking entry — key levels and the active symbol are untouched). Say so
          plainly instead of leaving the trader to wonder why a removed ticker is still
          selected on the charts.
        */}
        {selected !== '' && !entries.some((e) => e.symbol.toUpperCase() === selected) ? (
          <div
            className="mon-viewing-note"
            style={{
              padding: '3px 8px',
              fontSize: '9px',
              fontFamily: 'var(--font-mono)',
              letterSpacing: '0.04em',
              color: 'var(--text-muted)',
              borderBottom: '1px solid var(--border-dim)',
            }}
            title="The charts follow the ACTIVE ticker, which is independent of this radar list. Removing a ticker here never changes what the charts display."
          >
            VIEWING {selected} · NOT ON RADAR
          </div>
        ) : null}

        <div className="mon-table">
          <RadarTableHeader
            addButton={
              <button
                className="mon-add-btn"
                onClick={handleAdd}
                disabled={!decision.ok}
                title={
                  decision.ok
                    ? `ADD ${selected} TO RADAR — saved and TRACKED (background data). Arm it separately if needed.`
                    : alreadyOnRadar
                      ? 'THIS SYMBOL IS ALREADY ON THE RADAR'
                      : 'SELECT A SYMBOL IN THE TOP TICKER BAR'
                }
              >
                <Plus size={11} />
                ADD
              </button>
            }
          />

          {entries.length === 0 ? (
            // A normal empty table, NOT a second "enter a symbol" prompt: the ticker bar
            // at the top of the window is the one place that says so.
            <div className="mon-empty">NO SYMBOLS ON THE RADAR</div>
          ) : (
            entries.map((entry) => (
              <RadarRow
                key={entry.symbol}
                entry={entry}
                range={radarRange(quotes[entry.symbol] ?? null)}
                selected={entry.symbol.toUpperCase() === selected}
                levels={levelTooltip(entry.symbol)}
                levelArming={levelViews.get(entry.symbol)?.summary ?? EMPTY_LEVEL_SUMMARY}
                proximity={proximity[entry.symbol]}
                atrBySymbol={atrBySymbol ?? {}}
                keyLevels={keyLevels}
                onSelect={() => onSelect(entry.symbol)}
                onOpenPaper={onOpenPaper}
                onError={setError}
                universe={universe}
                onRemove={() => handleRemove(entry.symbol)} paperSnapshot={paperSnapshot}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * The day-range bar: LOD ━━━━━●━━━━━ HOD.
 *
 * Rendered with the marker positioned as a percentage of the track, so it is a direct
 * read of the real ratio rather than a decorative icon. The BAR is the primary
 * representation — the `LOD`/`HOD` words are deliberately gone from the row (they
 * competed with LAST for attention); the exact low, high and last live in the tooltip.
 * When the range is unavailable the track is replaced by an explicit unavailable cell —
 * never a plausible-looking bar.
 */
const RangeBar: React.FC<{ range: RadarRange }> = ({ range }) => {
  const percent = rangePercent(range);

  if (range.status !== 'OK' || percent === null) {
    return (
      <span className="radar-range radar-range-none" title={rangeTooltip(range)}>
        <span className="radar-range-none-label">{range.status === 'NO_QUOTE' ? 'NO QUOTE' : 'NO RANGE'}</span>
      </span>
    );
  }

  return (
    <span className={`radar-range tone-${rangeTone(range)}`} title={rangeTooltip(range)}>
      <span
        className="radar-range-track"
        aria-label={`LAST at ${percent}% of genuine day range`}
        style={{
          background: `linear-gradient(to right, var(--color-red) 0 ${100 - percent}%, var(--color-green) ${100 - percent}% 100%)`,
        }}
      >
        <span className="radar-range-mark" style={{ left: `${percent}%` }} />
      </span>
    </span>
  );
};

const RadarRow: React.FC<{
  entry: TickerEntry;
  range: RadarRange;
  selected: boolean;
  levels: string;
  /** Ticker arming picture, counted from this symbol's key levels ONLY. */
  levelArming: KeyLevelSummary;
  proximity: RadarProximity;
  atrBySymbol?: Readonly<Record<string, number | null>>;
  keyLevels: KeyLevelStore;
  onSelect: () => void;
  onOpenPaper?: () => void;
  onError: (error: string | null) => void;
  universe: TickerUniverseStore;
  onRemove: () => void;
  paperSnapshot: {
    positions: readonly {
      symbol: string;
      direction: 'LONG' | 'SHORT';
      quantity: number;
      averageEntry: number;
      currentPrice: number;
      openPnL: number;
      openR: number;
    }[];
  };
}> = ({ entry, range, selected, levels, levelArming, proximity, atrBySymbol, keyLevels, onSelect, onOpenPaper, onError, universe, onRemove, paperSnapshot }) => {
  const armedLevels = keyLevels.getArmedLevels(entry.symbol);
  const armedCount = levelArming.armedCount;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const dismiss = () => setMenuOpen(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const disarm = (levelId: string) => {
    disarmRadarLevels(keyLevels, entry.symbol, [levelId]);
    setMenuOpen(false);
  };

  const disarmAll = () => {
    disarmRadarLevels(keyLevels, entry.symbol, armedLevels.map((level) => level.id));
    setMenuOpen(false);
  };

  const setTracked = (tracked: boolean) => {
    // Armed-only rows have no universe entry yet. Explicitly checking TRACKED creates the
    // canonical universe entry; disarming never does so and never affects manual tracking.
    const result = universe.hasTicker(entry.symbol)
      ? universe.setMonitored(entry.symbol, tracked)
      : tracked
        ? universe.addTicker(entry.symbol)
        : { ok: true as const };
    if (!result.ok) onError(reasonText(result));
    else onError(null);
  };
  // Removal goes through the panel so TODAY's radar membership is dropped with it; the
  // row never reaches the stores directly.
  const remove = onRemove;

  const nearest = proximity.nearest;

  // Paper position for this symbol
  const paperPosition = paperSnapshot.positions.find((p) => p.symbol === entry.symbol);
  const plannedShares = (() => {
    const atr = atrBySymbol?.[entry.symbol] ?? null;
    if (typeof atr === 'number' && Number.isFinite(atr) && atr > 0) {
      const s = sizeEntry(10, atr);
      return s.ok ? s.shares : null;
    }
    return null;
  })();

  // ---- Beta 0.1.8 compact strategy row ---------------------------------------
  // The row projects REAL state (armed levels, measured distance, the engine's Hammer window,
  // an open paper position) into one line. Nothing here invents a setup or a signal.
  const rowModel = buildRadarRow({
    symbol: entry.symbol,
    last: typeof range.last === 'number' ? range.last : null,
    levels: keyLevels.getKeyLevels(entry.symbol),
    proximity,
    position: paperPosition
      ? {
          direction: paperPosition.direction,
          quantity: paperPosition.quantity,
          openPnL: paperPosition.openPnL,
          openR: paperPosition.openR,
        }
      : null,
    hammerWindowFor: (levelId) => {
      const engine = PaperTradingStore.get().engine;
      const w = engine.getHammerWindow(levelId);
      if (!w) return null;
      return { open: w.open, hasRejection: w.rejection !== undefined };
    },
  });

  const rowTitle = [
    `${entry.symbol} — SHOW THIS SYMBOL IN THE WORKSPACE (display only)`,
    rangeTooltip(range),
    `Status: ${rowModel.statusLabel} — ${rowModel.statusHint}`,
    `Levels: ${levels}`,
    rowModel.keyLevelPrice !== null
      ? `Nearest armed level: ${rowModel.keyLevelPrice.toFixed(2)} ${rowModel.keyLevelDirection ?? ''} · ${rowModel.setupLabel}`
      : 'Nearest armed level: none',
    rowModel.distancePct !== null
      ? `Distance: ${formatDistanceAbs(rowModel.distanceAbs, rowModel.aboveLevel)} (${formatDistancePct(rowModel.distancePct)})`
      : 'Distance: unavailable',
    paperPosition
      ? `Paper Position: ${paperPosition.direction} ${paperPosition.quantity} sh @ ${paperPosition.averageEntry.toFixed(2)} | Unrealized: ${paperPosition.openPnL >= 0 ? '+' : ''}$${paperPosition.openPnL.toFixed(2)} (${paperPosition.openR >= 0 ? '+' : ''}${paperPosition.openR.toFixed(2)}R)`
      : armedCount > 0
        ? `Planned Size: ${plannedShares !== null ? `${plannedShares} SH` : '—'}`
        : `No armed levels`,
    nearest.ok ? proximityTooltip(nearest.proximity, nearest.all) : (nearest.proximity.unavailableReason ?? ''),
  ]
    .filter((line) => line !== '')
    .join('\n');

  return (
    <div
      className={`mon-row radar-row${selected ? ' mon-row-sel' : ''}`}
      onClick={() => {
        onSelect();
        if (paperPosition && onOpenPaper) {
          onOpenPaper();
        }
      }}
      onContextMenu={(event) => {
        if (armedLevels.length === 0) return;
        event.preventDefault();
        setMenuOpen(true);
      }}
      title={rowTitle}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
          if (paperPosition && onOpenPaper) {
            onOpenPaper();
          }
        }
      }}
    >
      <span className="mon-sym font-mono">
        {entry.symbol}
        {selected ? <span className="radar-sel-dot" aria-label="active symbol" /> : null}
      </span>
      <span className="radar-last-cell">
        <span className="radar-last font-mono" title={rangeTooltip(range)}>
          {range.status === 'OK' && range.last !== null ? range.last.toFixed(2) : '—'}
        </span>
        <RangeBar range={range} />
      </span>
      <span
        className="radar-keylevel font-mono"
        data-band={rowModel.band}
        title={nearest.ok ? proximityTooltip(nearest.proximity, nearest.all) : undefined}
      >
        {rowModel.keyLevelPrice !== null ? rowModel.keyLevelPrice.toFixed(2) : '—'}
        {rowModel.armedCount > 1 ? <span className="radar-keylevel-count">+{rowModel.armedCount - 1}</span> : null}
      </span>
      {/* The SETUP cell carries the same five-state setup colour as the chart indicator.
          The colour is a pure function of the setup set (independent of armed/disarmed). */}
      <span
        className="radar-setup"
        aria-label="setup indicator"
        data-setups={rowModel.setups.join(',')}
        style={{ color: setupStateColor(rowModel.setups) }} />
      <span
        className={`radar-distance font-mono${rowModel.aboveLevel === null ? '' : rowModel.aboveLevel ? ' above' : ' below'}`}
      >
        {formatDistancePct(rowModel.distancePct)}
      </span>
      <span className={`radar-status radar-status-${rowModel.status}`} title={rowModel.statusHint}>
        {rowModel.statusLabel}
      </span>
      <span
        className="mon-actions"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {/* The ONLY ticker control. Tracking is a data decision and never touches a level. */}
        <label
          className="mon-cb"
          title="TRACKED — Dizer maintains the background market data required to monitor this symbol. Untracking keeps it on the RADAR and leaves every key level exactly as it is."
        >
          <input
            type="checkbox"
            checked={entry.monitored}
            onChange={(e) => setTracked(e.target.checked)}
            aria-label="TRACKED"
          />
          TRK
        </label>
        <button className="mon-del-btn" onClick={remove} title="REMOVE FROM RADAR">
          <Trash2 size={10} />
        </button>
      </span>
      {menuOpen ? (
        <div
          ref={menuRef}
          className="radar-context-menu"
          role="menu"
          aria-label={`Disarm ${entry.symbol} key levels`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {armedLevels.map((level) => (
            <button key={level.id} type="button" role="menuitem" onClick={() => disarm(level.id)}>
              DISARM {level.price.toFixed(2)}
            </button>
          ))}
          {armedLevels.length > 1 ? (
            <button type="button" role="menuitem" className="danger" onClick={disarmAll}>
              DISARM ALL ({armedLevels.length})
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

/** Kept as an alias so existing imports of the pre-rename name keep resolving. */
export const WatchlistPanel = RadarPanel;

/**
 * The radar's COLUMN ROW, and the whole of its chrome.
 *
 * There is no title bar: no `RADAR` label, no close control, and no reserved header row,
 * so the table starts at the very top of the pane. `+ ADD` lives HERE because it is a
 * table control, not a window title.
 *
 * WHY THE BUTTON IS THE SIXTH GRID CELL AND NOT A STRETCHED ROW: `.mon-head` and `.mon-row`
 * share one grid template, so a button placed in a wrapper <div> would take the header's
 * columns out of alignment with the data under them. Sitting in the row's own trailing
 * track — after the `TRACK` label it belongs beside — costs no column, cannot desynchronise
 * the columns, and cannot scroll away from the table it controls.
 *
 * The seven labels are `aria-hidden` individually (they only name columns the rows already
 * announce), which leaves the real ADD button exposed to assistive technology.
 */
const RadarTableHeader: React.FC<{ addButton: React.ReactNode }> = ({ addButton }) => (
  <div className="mon-head radar-head">
    <span className="mon-head-label" aria-hidden="true">
      SYMBOL
    </span>
    <span className="mon-head-label mon-head-right" aria-hidden="true">
      LAST
    </span>
    <span className="mon-head-label mon-head-level mon-head-right" aria-hidden="true">
      LEVEL
    </span>
    <span className="mon-head-label mon-head-setup" aria-hidden="true">
      SETUP
    </span>
    <span className="mon-head-label mon-head-dist mon-head-right" aria-hidden="true">
      DIST
    </span>
    <span className="mon-head-label" aria-hidden="true">
      STATUS
    </span>
    <span className="mon-head-tools">
      <span className="mon-head-label mon-head-actions" aria-hidden="true">
        TRACK
      </span>
      {addButton}
    </span>
  </div>
);

/**
 * Is the deterministic proximity fixture gallery requested?
 *
 * Dev-only (the caller also checks `import.meta.env.DEV`), read from the query string so it
 * needs no store wiring and cannot be reached by a normal reload of the saved workspace.
 */
function fixturesRequested(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('radar-fixtures') === '1';
  } catch {
    return false;
  }
}

/**
 * Human text for any store mutation failure. Accepts both the universe result and the
 * radar-day result (their reason sets overlap, minus the key-level-only codes).
 */
type MutationResult = { ok: true } | { ok: false; reason: string };

function reasonText(result: MutationResult): string | null {
  if (result.ok) return null;
  switch (result.reason) {
    case 'INVALID_SYMBOL':
      return 'INVALID SYMBOL (A-Z, 0-9, . or -; 1-10 chars)';
    case 'DUPLICATE_SYMBOL':
      return 'ALREADY ON THE RADAR';
    case 'NOT_FOUND':
      return 'SYMBOL NOT FOUND';
    case 'INVALID_PRICE':
    case 'INVALID_LABEL':
    case 'INVALID_KEY_LEVEL':
      return 'KEY LEVEL ERROR — CLOSE AND REOPEN THE PANEL';
    case 'PERSISTENCE_FAILED':
      return 'COULD NOT SAVE — CHANGES RETAINED IN MEMORY';
    default:
      return 'RADAR UPDATE FAILED';
  }
}
