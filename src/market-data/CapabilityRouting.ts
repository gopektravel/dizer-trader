/**
 * Paper Party — Capability Routing Controller + deterministic AUTO scoring (M6)
 *
 * Per-capability provider selection for the DATA SOURCES surface. AUTO is the default for
 * every capability; a manual override pins that capability to ONE provider and must
 * actually change routing (the subscription manager re-applies subscriptions on a change —
 * never just the UI text).
 *
 * AUTO is EVIDENCE-BASED, not a hard-coded vendor order. `scoreAutoProvider` weighs:
 *  - capability availability (declared AND connected)          [candidate gate]
 *  - latest message timestamp / freshness (per-symbol + provider-level data age)
 *  - degraded feed (status errorMessage penalty)
 * Ties are broken by REGISTRATION order in the caller so AUTO stays deterministic and
 * testable, and returning a capability to AUTO restores the preference order whenever
 * no evidence favours any candidate. Network latency is not measured yet, so no latency
 * number is invented.
 *
 * Source identity is never destroyed by routing: a routing change only moves which
 * provider a capability's SUBSCRIPTION is opened on; already-buffered normalized rows keep
 * their `source` stamps, and the manager invalidates freshness on a supplier switch.
 */

import { MarketDataProvider, CapabilityRouter, providerFeed } from './MarketDataProvider';
import { MarketDataCapability, Timeframe } from '../types/marketData';
import { feedEligibility, eligibilityNote } from './feedEligibility';
import { providerHealthFault } from './providerHealth';

/** A manual override: 'AUTO' (default) or a registered provider name. */
export type CapabilityOverride = 'AUTO' | string;

export const AUTO_OVERRIDE: CapabilityOverride = 'AUTO';

/** Evidence the manager feeds into AUTO scoring. Source identity is preserved separately. */
export interface AutoRoutingEvidence {
  /** Age ms of the freshest data THIS symbol delivered from this provider, or null. */
  symbolDataAgeMs: number | null;
  /** Age ms of the freshest data THIS provider delivered for the capability on ANY symbol. */
  providerDataAgeMs: number | null;
  /** Freshness window for the capability (null when the capability is not live-tracked). */
  stalenessMs: number | null;
  /**
   * When this provider last returned an EMPTY historical backfill (0 bars) for the
   * symbol, or null when it never has. Only fed for `historicalBars` — real delivery
   * evidence that demotes the empty supplier so AUTO falls through to one that wrote bars.
   */
  historicalEmptyMs?: number | null;
  /** 0..100 score from actual 1m session/date coverage (only for historicalBars). */
  historicalCoverageScore?: number | null;
  /**
   * True when the provider carries a GENUINE health fault relevant to this capability
   * (`TRANSPORT_ERROR` / `PROVIDER_ERROR` / `STALE`), as classified by `providerHealth`.
   *
   * Distinct from `requestError`, which is a per-(symbol, capability) REQUEST failure. This is
   * the provider's OWN health, and it exists so current health can outrank past delivery
   * evidence in serviceability (D21). A `NOT_ELIGIBLE_THIS_SESSION` condition is NOT a fault
   * and must never set this (D18).
   */
  healthFault?: boolean;
  /**
   * A REQUEST for this (symbol, capability) FAILED on this provider and is still
   * surfaced (capability-error). A failing channel must demote so AUTO can move the
   * capability to a provider that actually delivers; it is cleared by real data.
   */
  requestError?: string | null;
  /**
   * Measured wall-clock duration of the last historical backfill this provider served
   * for the symbol (only fed for `historicalBars`). Real measurement — never a guess.
   * A pathologically slow request (hung gateway) is penalized so it stops dominating
   * seed time, but a fast healthy provider never wins by speed alone.
   */
  historicalFetchDurationMs?: number | null;
}

/**
 * Deterministic AUTO score for one candidate provider. Candidates that are not connected
 * or do not declare the capability score -1 and are never selected. Otherwise, higher is
 * better; callers break ties by registration order (first declared wins).
 */
export function scoreAutoProvider(
  provider: MarketDataProvider,
  capability: MarketDataCapability,
  evidence: AutoRoutingEvidence,
  timeframe?: Timeframe
): number {
  const status = provider.getStatus();
  const declared = provider.getCapabilities()[capability] === true;
  if (!status.connected || !declared) return -1;

  // FEELIGIBILITY GATE: a feed that may not supply canonical visual data for this
  // capability is never an AUTO candidate, no matter how fresh or well-covered its
  // evidence looks. Single-exchange feeds stay connected and keep delivering clearly
  // labelled MONITORING data through the monitoring surface — they simply never win the
  // canonical supply slot. Judged on the provider's DECLARED FEED, not its name, so a
  // future validated consolidated feed is unaffected.
  if (feedEligibility(providerFeed(provider), capability, timeframe) !== 'PRIMARY') return -1;

  let score = 1000; // connected + declares the capability

  // Evidence of genuine delivery beats a bare connected socket.
  if (evidence.symbolDataAgeMs !== null) score += 400;
  if (evidence.stalenessMs !== null && evidence.providerDataAgeMs !== null) {
    if (evidence.providerDataAgeMs <= evidence.stalenessMs) {
      score += 500; // this provider is currently PRODUCING fresh data somewhere
    }
  }
  // This symbol's own feed went stale → demote the current holder so a producing
  // alternative can take over (stale-provider failover is evidence-driven).
  if (
    evidence.symbolDataAgeMs !== null &&
    evidence.stalenessMs !== null &&
    evidence.symbolDataAgeMs > evidence.stalenessMs
  ) {
    score -= 800;
  }
  if (providerHealthFault(status).isFault) score -= 500; // genuinely degraded feed
  if (evidence.requestError) score -= 600; // a live REQUEST failed on this provider
  // An empty HISTORICAL backfill is real delivery evidence: demote that provider so AUTO
  // prefers a supplier that actually returned bars. The demotion self-heals as the empty
  // result ages past the capability's staleness window.
  const emptyMs = evidence.historicalEmptyMs ?? null;
  if (
    capability === 'historicalBars' &&
    emptyMs !== null &&
    Date.now() - emptyMs <= STALE_HISTORICAL_MS
  ) {
    score -= 800;
  }
  if (capability === 'historicalBars' && evidence.historicalCoverageScore != null) {
    score += Math.round(evidence.historicalCoverageScore * 10);
  }
  // A measured slow historical fetch is real evidence that this provider dominated seed
  // time (e.g. a hung gateway timing out at ~60s). Capped penalty so it can never exceed
  // what genuine delivery/freshness earns, and never masks a request failure.
  if (
    capability === 'historicalBars' &&
    evidence.historicalFetchDurationMs != null &&
    evidence.historicalFetchDurationMs >= SLOW_HISTORICAL_FETCH_MS
  ) {
    score -= 250;
  }
  return score;
}

/** Time window during which an empty historical backfill demotes its provider. */
export const STALE_HISTORICAL_MS = 300_000;

/** A historical backfill slower than this is penalized in AUTO evidence. */
export const SLOW_HISTORICAL_FETCH_MS = 15_000;

/**
 * Manual per-capability overrides. Non-React, subscriber-based so the Data Sources UI can
 * stay in sync while the manager honors the same overrides for subscription routing.
 */
export class CapabilityRoutingController {
  private readonly overrides = new Map<MarketDataCapability, string>();
  private readonly listeners = new Set<() => void>();

  /** Pins `capability` to `choice` ('AUTO' returns it to autonomous selection). */
  setOverride(capability: MarketDataCapability, choice: CapabilityOverride): void {
    const value = (choice ?? AUTO_OVERRIDE).trim();
    const normalized = !value || value === AUTO_OVERRIDE ? AUTO_OVERRIDE : value;
    const current = this.overrides.get(capability) ?? AUTO_OVERRIDE;
    if (normalized === AUTO_OVERRIDE) {
      if (current === AUTO_OVERRIDE) return; // no-op: nothing changed
      this.overrides.delete(capability);
    } else {
      if (current === normalized) return; // no-op: nothing changed
      this.overrides.set(capability, normalized);
    }
    this.listeners.forEach((listener) => listener());
  }

  getOverride(capability: MarketDataCapability): CapabilityOverride {
    return this.overrides.get(capability) ?? AUTO_OVERRIDE;
  }

  isAuto(capability: MarketDataCapability): boolean {
    return this.getOverride(capability) === AUTO_OVERRIDE;
  }

  getOverrides(): Partial<Record<MarketDataCapability, string>> {
    const out: Partial<Record<MarketDataCapability, string>> = {};
    for (const [capability, provider] of this.overrides) {
      out[capability] = provider;
    }
    return out;
  }

  /**
   * The override PINNED to a capability, only when it is a registered, connected provider
   * that DECLARES the capability AND whose FEED is eligible to supply canonical data for
   * it. Returns null for AUTO or any truthless pin (an unsupported override consequently
   * routes to null → capability UNAVAILABLE, honestly).
   *
   * A manual pin is authoritative about WHICH connected provider is preferred; it is NOT
   * a licence to route a feed that may not supply canonical data. Pinning a
   * single-exchange feed for an intraday/quote/trade capability therefore resolves to
   * null and the surface reports UNAVAILABLE, rather than silently showing single-exchange
   * data as if it were the market.
   */
  getPinnedProvider(
    router: CapabilityRouter,
    capability: MarketDataCapability,
    timeframe?: Timeframe
  ): MarketDataProvider | null {
    const override = this.getOverride(capability);
    if (override === AUTO_OVERRIDE) return null;
    const provider = router.get(override);
    if (!provider) return null;
    if (!provider.getStatus().connected) return null;
    if (!provider.getCapabilities()[capability]) return null;
    if (feedEligibility(providerFeed(provider), capability, timeframe) !== 'PRIMARY') return null;
    return provider;
  }

  /**
   * Why a manual pin is NOT honoured (honest surface note), or undefined when it is
   * honoured / the capability is on AUTO.
   */
  explainUnhonouredPin(
    router: CapabilityRouter,
    capability: MarketDataCapability,
    timeframe?: Timeframe
  ): string | undefined {
    const override = this.getOverride(capability);
    if (override === AUTO_OVERRIDE) return undefined;
    const provider = router.get(override);
    if (!provider) return `Provider '${override}' is not registered.`;
    if (!provider.getStatus().connected) return `Provider '${override}' is not connected.`;
    if (!provider.getCapabilities()[capability]) {
      return `Provider '${override}' does not declare '${capability}'.`;
    }
    return eligibilityNote(providerFeed(provider), capability, timeframe);
  }

  /** Fires when any override changes (the manager re-applies routing on this). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
