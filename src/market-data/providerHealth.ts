// Provider-health classification.
//
// WHY THIS MODULE EXISTS
//
// Before this, a provider's health was inferred from a single free-text `errorMessage`. That
// conflation caused a measured production defect: Moomoo/OpenD replies to an overnight/ATH
// subscription with
//
//     "Failed to retrieve US stock overnight session status."
//
// That is a POLITE DECLINE of a capability in the current session. It was written straight
// into `status.errorMessage`, which three downstream consumers all read as "provider is
// broken":
//
//   1. `CapabilityRouting` score -= 500
//   2. `shouldYieldHistoricalOwnership` -> `incumbent-reports-error` -> surrender canonical
//       historical ownership, silently halting the current-day 1m bar channel
//   3. the Data Sources UI -> capability ERROR
//
// The distinction that was missing is between "this provider is broken" and "this capability
// is not available in the market session that is currently open". Those have OPPOSITE
// correct responses, so they cannot share one string. This module performs that separation
// once, in one place, so every consumer agrees.

import type { MarketDataCapability, ProviderHealthState } from '../types/marketData';
import type { MarketDataProviderStatus } from '../types/marketData';

/**
 * Outcome of classifying a raw provider failure.
 *
 * `isFault` is the single question every health consumer actually needs answered:
 * "should this reduce the provider's standing?" It is FALSE for
 * `NOT_ELIGIBLE_THIS_SESSION`, which is the whole point of the classification. A session
 * decline is information, not damage.
 */
export interface HealthDiagnosis {
  state: ProviderHealthState;
  isFault: boolean;
  /** True when the condition is expected to clear without operator action. */
  retryable: boolean;
  /** Capability the diagnosis applies to, when it is capability-scoped. */
  scope?: MarketDataCapability;
  /** The message that was classified, for provenance. Never rewritten or discarded. */
  detail: string;
}

/**
 * Session-eligibility declines.
 *
 * These are matched on the PROVIDER'S OWN vocabulary, not on a guess. Each phrase is one
 * Moomoo/OpenD uses to say "you asked for something the current session does not serve":
 *
 *   - "Failed to retrieve US stock overnight session status." — the exact measured ATH reply.
 *   - "overnight session" / "extended hours" — the session-scoped family.
 *   - "session status" — the umbrella phrase OpenD uses for session metadata lookups.
 *
 * Deliberately NOT matched: "not subscribed", "permission", "entitlement". Those are genuine
 * CAPABILITY faults (a plan does not include the data) and must keep failing over — treating
 * them as session noise would hide a real, permanent loss of entitlement.
 */
const SESSION_INELIGIBILITY_PATTERNS: readonly RegExp[] = [
  /Failed to retrieve US stock overnight session status/i,
  /overnight session status/i,
  /session status is not available/i,
  /not available (?:during|in) (?:the )?(?:current|this) session/i,
  /\bovernight session\b/i,
];

/**
 * Transport faults: the connection/socket/upstream path failed. These are genuinely the
 * provider being unreachable, and MUST keep failing over exactly as before.
 */
const TRANSPORT_PATTERNS: readonly RegExp[] = [
  /network interruption/i,
  /disconn/i,
  /connection (?:reset|refused|closed|lost|aborted)/i,
  /socket/i,
  /timed? ?out/i,
  /timeout/i,
  /gateway not reachable/i,
  /NN_ProtoRet_ByDisConnOrCacnel/i,
  /NN_ProtoRet_TimeOut/i,
  /reconnecting/i,
];

/**
 * Classifies a raw provider failure message into an explicit health state.
 *
 * `connected` matters: an identical string means different things depending on whether the
 * transport is currently up. "overnight session status" from a CONNECTED provider is a
 * session decline; the same text from a DISCONNECTED provider is a symptom, not a cause.
 */
export function classifyProviderFailure(
  message: string | undefined | null,
  options: { connected: boolean; scope?: MarketDataCapability }
): HealthDiagnosis {
  const detail = (message ?? '').trim();
  if (!detail) {
    return {
      state: 'HEALTHY',
      isFault: false,
      retryable: true,
      scope: options.scope,
      detail: '',
    };
  }

  // Order matters. A session decline is checked FIRST because some of its phrasings also
  // contain transport-ish words ("Failed to RETRIEVE ... session status"), and misreading a
  // polite decline as a transport fault would restore exactly the ownership surrender this
  // classification exists to prevent.
  if (SESSION_INELIGIBILITY_PATTERNS.some((pattern) => pattern.test(detail))) {
    return {
      state: 'NOT_ELIGIBLE_THIS_SESSION',
      isFault: false,
      retryable: true,
      scope: options.scope,
      detail,
    };
  }

  if (TRANSPORT_PATTERNS.some((pattern) => pattern.test(detail))) {
    return {
      state: 'TRANSPORT_ERROR',
      isFault: true,
      retryable: true,
      scope: options.scope,
      detail,
    };
  }

  // A capability-scoped failure on a CONNECTED provider is a capability error: the specific
  // capability failed while the provider itself is still serving. The distinction matters
  // because it must not demote unrelated capabilities.
  if (options.connected) {
    return {
      state: 'CAPABILITY_ERROR',
      isFault: true,
      retryable: false,
      scope: options.scope,
      detail,
    };
  }

  return {
    state: 'PROVIDER_ERROR',
    isFault: true,
    retryable: false,
    scope: options.scope,
    detail,
  };
}

/**
 * The one accessor every health consumer should use.
 *
 * Returns the explicit `healthState` when a provider sets one, and otherwise falls back to
 * classifying the legacy `errorMessage`. The fallback is what keeps providers that have not
 * been migrated behaving correctly: a session decline still never counts as a fault.
 */
export function providerHealthFault(
  status: Pick<MarketDataProviderStatus, 'healthState' | 'errorMessage' | 'connected'>
): HealthDiagnosis {
  if (status.healthState === 'NOT_ELIGIBLE_THIS_SESSION') {
    return {
      state: 'NOT_ELIGIBLE_THIS_SESSION',
      isFault: false,
      retryable: true,
      detail: status.errorMessage ?? '',
    };
  }
  if (status.healthState === 'HEALTHY') {
    return { state: 'HEALTHY', isFault: false, retryable: true, detail: '' };
  }
  if (status.healthState) {
    return {
      state: status.healthState,
      isFault: true,
      retryable: status.healthState === 'TRANSPORT_ERROR' || status.healthState === 'STALE',
      detail: status.errorMessage ?? '',
    };
  }
  // No explicit state: classify the message so an unmigrated provider still cannot turn a
  // session decline into a fault.
  return classifyProviderFailure(status.errorMessage, { connected: status.connected });
}

/** True when `message` is a session-scoped decline rather than a provider fault. */
export function isSessionIneligibilityMessage(message: string | undefined | null): boolean {
  const detail = (message ?? '').trim();
  if (!detail) return false;
  return SESSION_INELIGIBILITY_PATTERNS.some((pattern) => pattern.test(detail));
}
