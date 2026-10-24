/**
 * Paper Party — Feed Eligibility (single-exchange vs consolidated)
 *
 * Routing must decide eligibility from the FEED A PROVIDER ACTUALLY SERVES, never from
 * the provider's name. This module is the one place that answers:
 *
 *   "May this feed supply this capability to canonical, user-facing visual data?"
 *
 * Why a feed axis exists at all: a single-exchange feed (Alpaca's IEX) is ~2% of
 * consolidated US volume, so its prints, quotes and intraday bars are NOT the market.
 * Presenting them as the canonical chart/T&S/last-price would silently substitute
 * single-exchange data for consolidated data — a correctness failure, not a preference.
 *
 * But a single-exchange feed is NOT worthless, and this module deliberately does not
 * throw it away:
 *
 *  - DAILY historical candles from a single-exchange feed remain PRIMARY-eligible, because
 *    the official daily OHLC bar is published/consolidated and (unlike intraday) is not
 *    rebuilt from the exchange's own print stream. Coverage and data quality are still
 *    verified per request (`HistoricalBarCoverage`), so a sparse or degraded daily series
 *    is demoted by real evidence rather than by vendor policy.
 *  - Intraday candles, intraday VWAP, primary Time & Sales and primary live price /
 *    bid-ask are NOT primary-eligible on a single-exchange feed. Those consumers get
 *    honest UNAVAILABLE / stale reporting instead of a thinner substitute.
 *
 * Every OTHER feed — including a future, separately validated Alpaca SIP (or any CTA/UTP
 * consolidated feed) — normalizes to CONSOLIDATED and is therefore PRIMARY-eligible
 * everywhere. Nothing here keys off the string "Alpaca", so validating a SIP feed later
 * cannot accidentally leave it excluded.
 *
 * MONITORING is a first-class, clearly-labelled tier rather than a silent exclusion:
 * monitoring-grade data (and the strategy engine's preliminary evaluation inputs) is
 * served through explicitly non-canonical accessors that always carry the feed label, so
 * an IEX-only price can never be mistaken for an authoritative full-market execution
 * signal. Trading rules live in the strategy engine, not here.
 */

import type { MarketDataCapability, Timeframe } from '../types/marketData';

/**
 * Feed class of a data source.
 *  - CONSOLIDATED  full-market / consolidated tape (Moomoo, Webull, Alpaca SIP, ...)
 *  - IEX           IEX single-exchange only (Alpaca free tier)
 */
export type MarketDataFeed = 'CONSOLIDATED' | 'IEX';

/**
 * How a feed may be used for a (capability, timeframe) pair.
 *  - PRIMARY     may supply canonical, user-facing visual data
 *  - MONITORING  may supply monitoring / preliminary-evaluation signals, clearly
 *                labelled, NEVER canonical visual data
 */
export type FeedEligibility = 'PRIMARY' | 'MONITORING';

/**
 * Feed tokens that mean "IEX single-exchange only". Everything else — including unknown,
 * missing, or future feed names — is treated as CONSOLIDATED so a newly validated feed is
 * never accidentally excluded by omission.
 */
const SINGLE_EXCHANGE_FEEDS = new Set(['iex', 'i-ex', 'iex-only']);

/** Normalizes any provider-reported feed token to a feed class. */
export function normalizeFeed(feed: string | null | undefined): MarketDataFeed {
  if (typeof feed !== 'string') return 'CONSOLIDATED';
  return SINGLE_EXCHANGE_FEEDS.has(feed.trim().toLowerCase()) ? 'IEX' : 'CONSOLIDATED';
}

/** True when the token names a single-exchange feed (the IEX-only case). */
export function isSingleExchangeFeed(feed: string | null | undefined): boolean {
  return normalizeFeed(feed) === 'IEX';
}

/** True when `timeframe` is an intraday (non-daily) resolution. */
export function isIntradayTimeframe(timeframe: Timeframe | null | undefined): boolean {
  return timeframe !== undefined && timeframe !== null && timeframe !== 'D';
}

/**
 * THE eligibility predicate. Pure, total, and the only authority consulted by AUTO
 * scoring, manual pinning and every historical cascade.
 *
 * @param feed       the feed actually serving this data (never a provider name)
 * @param capability the capability being routed
 * @param timeframe  required for `historicalBars`: DAILY stays primary-eligible on a
 *                   single-exchange feed, intraday does not. Omitted/unknown timeframes are
 *                   treated conservatively as intraday.
 */
export function feedEligibility(
  feed: MarketDataFeed,
  capability: MarketDataCapability,
  timeframe?: Timeframe | null
): FeedEligibility {
  if (feed === 'CONSOLIDATED') return 'PRIMARY';
  // Single-exchange feed. Only DAILY historical candles remain primary-eligible.
  if (capability === 'historicalBars' && timeframe === 'D' && !isIntradayTimeframe(timeframe)) {
    return 'PRIMARY';
  }
  return 'MONITORING';
}

/** Convenience: may this feed supply canonical visual data for (capability, timeframe)? */
export function isPrimaryEligible(
  feed: MarketDataFeed,
  capability: MarketDataCapability,
  timeframe?: Timeframe | null
): boolean {
  return feedEligibility(feed, capability, timeframe) === 'PRIMARY';
}

/**
 * Human-readable reason a feed is not primary-eligible, for honest UI/supply notes.
 * Never implies the data is wrong — only that it is not the full market.
 */
export function eligibilityNote(
  feed: MarketDataFeed,
  capability: MarketDataCapability,
  timeframe?: Timeframe | null
): string | undefined {
  if (feedEligibility(feed, capability, timeframe) === 'PRIMARY') return undefined;
  return (
    `${feed} is a single-exchange feed and cannot supply canonical ` +
    `${capability}${timeframe ? ` ${timeframe}` : ''} (not full-market data). ` +
    `Available as clearly-labelled monitoring data only.`
  );
}

/**
 * Label stamped on monitoring-grade rows so a single-exchange price can never be read as
 * an authoritative full-market execution signal.
 */
export function monitoringLabel(feed: MarketDataFeed, providerName: string): string {
  return feed === 'IEX' ? `${providerName} (IEX single-exchange — monitoring only)` : providerName;
}