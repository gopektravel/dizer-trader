/**
 * Paper Party — Intelligent AUTO Data Router (M6)
 *
 * Stateful, deterministic, NON-React per-capability AUTO selection with real
 * failover/recovery hysteresis. It sits BELOW the subscription manager (and hence below
 * React): the strategy engine and the UI both read whatever the manager resolved, and a
 * manual override pins a capability in `CapabilityRoutingController` — the router never
 * overrides a pin.
 *
 * Why a state machine on top of the existing `scoreAutoProvider` evidence scoring?
 * A stateless per-call "pick highest score" re-resolves on EVERY read, so two healthy
 * providers with slightly different freshness flips back and forth (flapping). This
 * router keeps ONE current owner per capability and only changes it under strict
 * conditions, so AUTO is stable and testable:
 *
 *  - **Hysteresis:** a healthy owner STAYS the owner no matter how tempting another
 *    candidate's score looks. The capability only moves when the owner is demonstrably
 *    UNSERVICEABLE (disconnected, request error, genuinely stale, or recently empty
 *    historical backfill).
 *  - **Failover:** an unserviceable owner moves the capability to the best remaining
 *    candidate (best = `scoreAutoProvider`, ties broken by registration order). The
 *    failed-away owner is remembered as the "home" to recover toward.
 *  - **Recovery with dwell:** the home provider is recovered to only after it has been
 *    continuously serviceable for `recoveryDwellMs`. Hitting serviceability once never
 *    bounces a feed back — flaky feeds earn their return.
 *  - **Session-aware staleness:** when the US session is CLOSED (weekend/holiday — every
 *    connected provider reports `sessionPhase === 'CLOSED'`), live staleness stops
 *    counting against a provider: absent ticks are expected, so AUTO must not fail over
 *    or flap just because nothing flows after hours.
 *  - **Request errors demote:** a surfaced request failure makes the owner
 *    unserviceable for that (symbol, capability) so the capability can move to a
 *    provider that genuinely delivers; real data arriving clears the error and the
 *    recovery dwell applies.
 *
 * DETERMINISM: given the same candidates, evidence and clock, `resolve` returns the same
 * provider. `rank` is a pure ordering helper (score desc, registration-order tie-break)
 * reused by the historical cascade. State resets are explicit (tests inject `now`) and
 * every transition is unit-testable with a fake clock.
 */

import { MarketDataProvider } from './MarketDataProvider';
import { MarketDataCapability } from '../types/marketData';
import { scoreAutoProvider, STALE_HISTORICAL_MS } from './CapabilityRouting';
import type { AutoRoutingEvidence } from './CapabilityRouting';

export interface AutoRouterOptions {
  /** How long a failed-away "home" provider must remain serviceable before AUTO recovers to it. */
  recoveryDwellMs?: number;
  /** Injectable clock (default `Date.now`) so dwell logic is deterministic in tests. */
  now?: () => number;
}

/**
 * Session context for staleness. `live` is true when the market is open OR the session
 * phase is unknown (conservative: normal staleness windows apply). It is false only when
 * EVERY connected provider explicitly reports a CLOSED session.
 */
export interface AutoRouterSession {
  live: boolean;
}

export class AutoDataRouter {
  private readonly recoveryDwellMs: number;
  private readonly nowImpl: () => number;

  /** capability → the provider that currently OWNS the capability (or null). */
  private readonly current = new Map<MarketDataCapability, MarketDataProvider | null>();
  /** capability → the "home" provider AUTO failed away from and will recover toward. */
  private readonly recoverTo = new Map<MarketDataCapability, MarketDataProvider | null>();
  /** capability → when the home last BECAME serviceable (dwell clock; cleared when it breaks). */
  private readonly recoverSince = new Map<MarketDataCapability, number>();

  constructor(options: AutoRouterOptions = {}) {
    this.recoveryDwellMs = options.recoveryDwellMs ?? 10_000;
    this.nowImpl = options.now ?? (() => Date.now());
  }

  now(): number {
    return this.nowImpl();
  }

  /**
   * Deterministic per-capability AUTO selection. `candidates` must already be the
   * connected, capability-declaring providers (the manager filters); `evidenceFor`
   * supplies the per-(provider, symbol) freshness/health evidence used for both
   * ownership and ordering decisions.
   */
  resolve(
    capability: MarketDataCapability,
    candidates: MarketDataProvider[],
    evidenceFor: (provider: MarketDataProvider) => AutoRoutingEvidence,
    session: AutoRouterSession
  ): MarketDataProvider | null {
    const now = this.now();
    const owner = this.current.get(capability) ?? null;
    const home = this.recoverTo.get(capability) ?? null;
    const alive = (p: MarketDataProvider | null): p is MarketDataProvider =>
      p !== null && candidates.includes(p);

    // Recover-to bookkeeping: only a live, currently-serviceable home accrues dwell time.
    if (home !== null && home === owner) {
      // No recovery outstanding (we are already on the home).
      this.recoverTo.delete(capability);
      this.recoverSince.delete(capability);
    } else if (home === null) {
      this.recoverSince.delete(capability);
    } else if (alive(home) && this.isServiceable(capability, evidenceFor(home), session)) {
      if (!this.recoverSince.has(capability)) this.recoverSince.set(capability, now);
    } else {
      // Home is dead/stale right now — recovery is NOT accruing (a re-connecting feed must
      // earn its return). We keep the home memory: it is released only when we successfully
      // recover to it or when a new failover displaces it (below).
      this.recoverSince.delete(capability);
    }

    // A healthy owner STAYS the owner (hysteresis — no flapping on score deltas).
    if (alive(owner) && this.isServiceable(capability, evidenceFor(owner), session)) {
      const home = this.recoverTo.get(capability) ?? null;
      const since = this.recoverSince.get(capability);
      if (home !== null && home !== owner && since !== undefined && now - since >= this.recoveryDwellMs) {
        // Home has been healthy for the dwell window → recover to it.
        this.current.set(capability, home);
        this.recoverTo.delete(capability);
        this.recoverSince.delete(capability);
        return home;
      }
      return owner;
    }

    // Owner absent or unserviceable → fail over to the best SERVICEABLE remaining
    // candidate. The owner itself is excluded from the pool: an unserviceable owner may
    // still out-score rivals on fresh-data bonuses, and it must never re-crown itself
    // while broken. A target that is itself unserviceable is never chosen either —
    // moving to another broken provider would just churn every resolve. If no serviceable
    // alternative exists (owner broken, rivals equally broken), we keep serving the
    // current owner anyway (its failure is surfaced honestly; never empty) and arm
    // recovery toward it.
    const best =
      this.rank(capability, candidates, evidenceFor).find(
        (p) => p !== owner && this.isServiceable(capability, evidenceFor(p), session)
      ) ?? null;
    if (best === null) {
      if (owner === null) {
        this.current.set(capability, null);
        return null;
      }
      if (home === null) {
        this.recoverTo.set(capability, owner);
        this.recoverSince.delete(capability);
      }
      this.current.set(capability, owner);
      return owner;
    }
    if (home === null) {
      // Remember the provider we failed away from (connected OR a full disconnect) so we
      // can recover toward it (once). A new failover WITH a home set replaces the current,
      // so a home is only ever about the provider the capability most recently left.
      this.recoverTo.set(capability, owner);
      this.recoverSince.delete(capability);
    }
    this.current.set(capability, best);
    return best;
  }

  /** Pure evidence ordering (score desc, registration order tie-break) — reuse for cascades. */
  rank(
    capability: MarketDataCapability,
    candidates: MarketDataProvider[],
    evidenceFor: (provider: MarketDataProvider) => AutoRoutingEvidence
  ): MarketDataProvider[] {
    return candidates
      .map((provider, index) => ({
        provider,
        index,
        score: scoreAutoProvider(provider, capability, evidenceFor(provider)),
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((entry) => entry.provider);
  }

  /**
   * A provider is UNSERVICEABLE when a request failed, its historical backfill recently
   * came back empty, or (live capabilities, open session) this symbol's feed is stale.
   * During a CLOSED session live staleness is suspended: absence of ticks is expected.
   */
  private isServiceable(
    capability: MarketDataCapability,
    evidence: AutoRoutingEvidence,
    session: AutoRouterSession
  ): boolean {
    if (evidence.requestError) return false;
    if (capability === 'historicalBars') {
      const emptyMs = evidence.historicalEmptyMs ?? null;
      if (emptyMs !== null && this.nowImpl() - emptyMs <= STALE_HISTORICAL_MS) {
        return false;
      }
      return true;
    }
    const stalenessMs = session.live ? (evidence.stalenessMs ?? null) : null;
    if (stalenessMs === null) return true;
    if (evidence.symbolDataAgeMs === null) return true;
    return evidence.symbolDataAgeMs <= stalenessMs;
  }
}