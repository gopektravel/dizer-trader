/**
 * Paper Party — system footer snapshot (pure, non-React)
 *
 * Everything the compact footer renders, derived here so the arithmetic is unit-tested
 * instead of inspected. One line, ET-authoritative:
 *
 *   09:14:32 ET | PREMARKET | OPEN IN 15:28 | DATA STALE | L1 - L2 - T&S - BARS -
 *
 * ONE SESSION ENGINE, NOT TWO: the phase and every boundary come from the SAME
 * `sessionFor` classifier the indicators and the chart session shading already use
 * (`src/indicators/session.ts`). This module adds no calendar of its own, so there is
 * exactly one source of truth for phase, DST, weekends and the NYSE holiday table. DST
 * correctness is therefore inherited from that engine rather than re-derived.
 *
 * COUNTDOWN HONESTY: the countdown always points FORWARD at a session event that has
 * not happened yet. In particular, once today's regular session is over the footer
 * switches to the NEXT trading day's open — `sessionFor` only returns
 * `nextRegularOpenMs` while CLOSED and that value is always in the future — so the
 * footer can never display a countdown to an open that already passed.
 *
 * DATA HONESTY: nothing here decides whether the feed is healthy. `dataStatus` maps
 * the REAL normalized `CapabilitySupply` items to a tone, using the same rules the
 * ticker bar's DATA control already uses. The running application alone never yields
 * "OK": a missing supply item is `off`, never green.
 */

import type { SessionPhase, SessionSnapshot } from '../../indicators/session';
import type { CapabilitySupply } from '../../types/marketData';
import { marketDataStatus, MARKET_DATA_STATUS_LABEL, type MarketDataStatusLevel } from './marketDataStatus';

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

/** ET wall-clock 'HH:MM:SS'. Always Eastern — it is the authoritative market clock. */
export function etClockLabel(nowMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(nowMs));
}

/** 'YYYY-MM-DD' ET calendar key of the NEXT session, for the "which day" hint. */
export function etDayLabel(atMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(atMs));
}

/**
 * Countdown as 'H:MM:SS', or 'MM:SS' under an hour. Clamped at zero so a snapshot
 * taken a millisecond late reads '00:00' rather than a negative duration.
 */
export function formatCountdown(msRemaining: number): string {
  const total = Math.max(0, Math.floor(msRemaining / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

// ---------------------------------------------------------------------------
// Session line
// ---------------------------------------------------------------------------

export const FOOTER_PHASE_LABEL: Record<SessionPhase, string> = {
  PRE_MARKET: 'PREMARKET',
  REGULAR: 'RTH',
  AFTER_HOURS: 'AFTER HOURS',
  CLOSED: 'CLOSED',
};

export interface FooterEvent {
  /** Short verb shown before the countdown, e.g. 'OPEN IN' / 'CLOSE IN'. */
  label: string;
  /** Absolute boundary the countdown runs toward. Always in the future. */
  atMs: number;
  /** 'TODAY' or the ET date of the boundary, so a multi-day gap is never ambiguous. */
  dayLabel: string;
}

export interface FooterSnapshot {
  /** 'HH:MM:SS' Eastern. */
  clock: string;
  phase: SessionPhase;
  phaseLabel: string;
  /** The next meaningful boundary, or null when none can be determined. */
  nextEvent: FooterEvent | null;
  /** Countdown text, or null when there is no upcoming event. */
  countdown: string | null;
  /** 'WEEKEND' / 'HOLIDAY' when the day itself explains the closure. */
  dayNote: string | null;
}

/**
 * The next session event strictly AFTER `nowMs`.
 *
 * Note the `dayLabel`: a CLOSED market more than a few hours from the open would
 * otherwise read as a vague "OPENS IN 14:22:07" with no idea which morning it lands on,
 * so the ET date of the boundary is surfaced whenever it is not today's.
 */
export function nextSessionEvent(nowMs: number, session: SessionSnapshot): FooterEvent | null {
  const todayKey = session.tradingDayKey;

  switch (session.phase) {
    case 'PRE_MARKET':
      return {
        label: 'OPEN IN',
        atMs: session.regularOpenMs,
        dayLabel: dayLabelFor(session.regularOpenMs, session.timeZone, todayKey),
      };
    case 'REGULAR':
      return {
        label: 'CLOSE IN',
        atMs: session.regularCloseMs,
        dayLabel: dayLabelFor(session.regularCloseMs, session.timeZone, todayKey),
      };
    case 'AFTER_HOURS':
      return {
        label: 'CLOSE IN',
        atMs: session.afterHoursCloseMs,
        dayLabel: dayLabelFor(session.afterHoursCloseMs, session.timeZone, todayKey),
      };
    case 'CLOSED': {
      // `nextRegularOpenMs` is null unless the classifier is in CLOSED, and is always
      // strictly in the future — so today's finished open is never announced.
      const at = session.nextRegularOpenMs;
      if (at === null || !Number.isFinite(at) || at <= nowMs) return null;
      return { label: 'OPENS IN', atMs: at, dayLabel: dayLabelFor(at, session.timeZone, todayKey) };
    }
    default:
      return null;
  }
}

function dayLabelFor(atMs: number, timeZone: string, todayKey: string): string {
  const key = etDayLabel(atMs, timeZone);
  return key === todayKey ? 'TODAY' : key;
}

/** Full footer session line. Pure; `session` is supplied by `sessionFor`. */
export function footerSnapshot(nowMs: number, session: SessionSnapshot): FooterSnapshot {
  const event = nextSessionEvent(nowMs, session);
  return {
    clock: etClockLabel(nowMs, session.timeZone),
    phase: session.phase,
    phaseLabel: FOOTER_PHASE_LABEL[session.phase],
    nextEvent: event,
    countdown: event ? formatCountdown(event.atMs - nowMs) : null,
    dayNote: session.isHoliday ? 'HOLIDAY' : session.isWeekend ? 'WEEKEND' : null,
  };
}

// ---------------------------------------------------------------------------
// Data health
// ---------------------------------------------------------------------------

export type HealthTone = 'live' | 'stale' | 'error' | 'off';

export type CapabilityKey = 'L1' | 'L2' | 'T&S' | 'BARS';

/**
 * Tone for ONE real supply item.
 *
 * Mirrors `TickerBar.supplyTone` exactly (both are display of the same normalized
 * state) so the footer's DATA dot can never disagree with the ticker bar's DATA chip.
 * A DELAYED feed is connected and delivered but is NOT live, so it is never green.
 */
export function supplyTone(item: CapabilitySupply | null | undefined): HealthTone {
  if (!item) return 'off';
  if (item.errorMessage) return 'error';
  if (!item.connected || item.quality === 'UNAVAILABLE' || item.supplier === null) return 'off';
  if (item.quality === 'DELAYED') return 'stale';
  if (item.stale) return 'stale';
  if (item.emptyResolved) return 'stale';
  return 'live';
}

/** Human state word for one capability: LIVE / DELAYED / STALE / NO DATA / ERROR / … */
export function supplyLabel(item: CapabilitySupply | null | undefined): string {
  if (!item) return 'LOADING';
  if (item.errorMessage) return 'ERROR';
  if (!item.connected || item.quality === 'UNAVAILABLE' || item.supplier === null) return 'UNAVAILABLE';
  if (item.quality === 'DELAYED') return 'DELAYED';
  if (item.stale) return 'STALE';
  if (item.emptyResolved) return 'NO DATA';
  return 'LIVE';
}

/** Aggregate tone across capabilities: any error dominates, then any signal. */
export function aggregateTone(tones: HealthTone[]): HealthTone {
  if (tones.length === 0) return 'off';
  if (tones.some((t) => t === 'error')) return 'error';
  if (tones.every((t) => t === 'live')) return 'live';
  if (tones.some((t) => t === 'live' || t === 'stale')) return 'stale';
  return 'off';
}

export interface FooterCapability {
  key: CapabilityKey;
  tone: HealthTone;
  label: string;
}

export interface FooterDataStatus {
  tone: HealthTone;
  /** 'DATA OK' / 'DATA STALE' / 'DATA ERROR' / 'NO DATA'. */
  text: string;
  /**
   * Beta 0.1.8: the richer market-data level (LIVE / DELAYED / STALE / CACHED / DISCONNECTED)
   * and its label, so the compact footer distinguishes a delayed feed and held (cached) data
   * from a real disconnection.
   */
  marketLevel: MarketDataStatusLevel;
  marketLabel: string;
  capabilities: FooterCapability[];
  /** Every supplied state, for one tooltip. Never a summary that hides an error. */
  detail: string;
}

const DATA_TEXT: Record<HealthTone, string> = {
  live: 'DATA OK',
  stale: 'DATA STALE',
  error: 'DATA ERROR',
  off: 'NO DATA',
};

/** Footer tone for a market-data level. A delayed feed is never green; cached is muted. */
const FOOTER_TONE_FOR_LEVEL: Record<MarketDataStatusLevel, HealthTone> = {
  LIVE: 'live',
  DELAYED: 'stale',
  STALE: 'stale',
  CACHED: 'off',
  DISCONNECTED: 'off',
};

export interface FooterDataContext {
  nowMs: number;
  marketOpen: boolean;
}

/**
 * Build the footer's data line from the REAL supply array.
 *
 * The four capabilities are the ones the workspace actually renders panels for. A
 * capability with no supply item at all is reported as `off`/LOADING — the footer never
 * reports a healthy DATA dot merely because the app is running.
 */
export function dataStatus(
  supply: readonly CapabilitySupply[],
  context?: FooterDataContext
): FooterDataStatus {
  const pick = (capability: CapabilitySupply['capability']): CapabilitySupply | null =>
    supply.find((item) => item.capability === capability) ?? null;

  const pairs: { key: CapabilityKey; item: CapabilitySupply | null }[] = [
    { key: 'L1', item: pick('quotes') },
    { key: 'L2', item: pick('depth') },
    { key: 'T&S', item: pick('trades') },
    { key: 'BARS', item: pick('streamingBars') ?? pick('historicalBars') },
  ];

  const items: FooterCapability[] = pairs.map(({ key, item }) => ({
    key,
    tone: supplyTone(item),
    label: supplyLabel(item),
  }));

  const tone = aggregateTone(items.map((c) => c.tone));

  // The richer level, when the caller supplies a clock and the session phase.
  const market =
    context === undefined
      ? null
      : marketDataStatus({ supply, marketOpen: context.marketOpen, nowMs: context.nowMs });
  const marketLevel: MarketDataStatusLevel = market ? market.level : tone === 'live' ? 'LIVE' : 'DISCONNECTED';
  const footerTone = market ? FOOTER_TONE_FOR_LEVEL[market.level] : tone;

  return {
    tone: footerTone,
    text: DATA_TEXT[tone],
    marketLevel,
    marketLabel: MARKET_DATA_STATUS_LABEL[marketLevel],
    capabilities: items,
    detail: `${market ? `${market.detail}  ·  ` : ''}${items.map((c) => `${c.key}: ${c.label}`).join('  ·  ')}`,
  };
}