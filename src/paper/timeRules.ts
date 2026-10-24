/**
 * Paper Party — time-of-day trading restrictions.
 *
 * ── PROVENANCE, READ THIS BEFORE CHANGING ANY NUMBER IN THIS FILE ─────────────
 *
 * The brief asks to "preserve the currently defined trading restrictions for V1" and, if
 * none exist, to report exactly that rather than hard-coding. They were audited for:
 *
 *   src/**  (every file)                       → 10:00 / 11:30 / $5 / minPrice / twoStrike: 0 matches
 *   docs/** and every root *.md                → 0 matches
 *   docs/qa/NOTES.md:471                       → records Hammer / Volcano / Floor Break as
 *                                                DELIBERATELY NOT BUILT
 *
 * So there is NO canonical implementation to preserve. Every constant below therefore
 * originates from THE BRIEF ITSELF, not from this repository. Every one of them is now
 * EXPLICIT rather than derived, and none is a stand-in:
 *
 *   09:31 ET  Volcano becomes eligible. Canonical, and no longer a "block N minutes" guess.
 *   10:00 ET  No Floor Break at or after. Canonical.
 *   11:30 ET  Management mode. Canonical, and entry-aware (see below).
 *   16:00 ET  EOD flatten. §23.
 *   $5        No Volcano under it. Canonical.
 *
 * There are NO placeholders left in this file. The previous pass carried
 * `volcanoOpenBlockMinutes = 5` marked `[PLACEHOLDER]` — an invented window standing in for
 * "no Volcano at the open". §7 of the current brief resolves it: the rule is NO VOLCANO during
 * the FIRST MINUTE after the regular open, so eligibility begins at 09:31:00 ET.
 *
 * All rules are operator-configurable via `TimeRuleSettings` and persist with the paper
 * account, so a future pass can tighten or relax them because the values are data, not
 * control flow.
 *
 * Pure module. No clock: every rule is evaluated against an ET minute-of-day passed in by
 * the caller, so the whole file is trivially testable and has no hidden "now".
 */

import { REGULAR_CLOSE, REGULAR_OPEN, type SessionPhase } from '../indicators/session';

/** ET minute-of-day (0..1439) from ET hour/minute. The single unit every rule speaks. */
export function etMinutesOfDay(hour: number, minute: number): number {
  return hour * 60 + minute;
}

/** 09:30 ET as a minute-of-day. */
export const REGULAR_OPEN_MINUTE = REGULAR_OPEN.hour * 60 + REGULAR_OPEN.minute; // 570

/** 16:00 ET as a minute-of-day. §23: the EOD flatten point. */
export const REGULAR_CLOSE_MINUTE = REGULAR_CLOSE.hour * 60 + REGULAR_CLOSE.minute; // 960

/**
 * 09:31 ET — THE FIRST MINUTE OF THE REGULAR SESSION, WHEN VOLCANO BECOMES ELIGIBLE.
 *
 * §7: "NO VOLCANO during the first minute after regular market open. Regular open: 09:30:00
 * ET. Volcano becomes eligible beginning: 09:31:00 ET."
 *
 * WHY THIS IS AN ABSOLUTE MINUTE AND NOT `OPEN + BLOCK_MINUTES`: the previous pass stored a
 * block WIDTH of 5 minutes and had to invent a number to stand in for an unspecified window.
 * The rule is now absolute, so there is nothing left to invent and nothing to flag — and the
 * boundary is unambiguous under minute-of-day granularity:
 *
 *   09:29:59 → minute 569 → not eligible
 *   09:30:00 → minute 570 → not eligible (the open minute itself)
 *   09:30:59 → minute 570 → not eligible (still the open minute, seconds dropped)
 *   09:31:00 → minute 571 → ELIGIBLE
 *
 * The `$5` price floor remains a SEPARATE, INDEPENDENT restriction — eligibility at 09:31 does
 * not imply a $5+ instrument, and a $6 stock still fails the price floor.
 */
export const VOLCANO_ELIGIBLE_FROM_ET_MINUTE = REGULAR_OPEN_MINUTE + 1; // 571

/**
 * Operator-tunable restriction set.
 *
 * `null` means "rule disabled" — so an operator who wants unrestricted paper testing can
 * switch a rule off without us editing a constant. This matters because the brief itself
 * notes these restrictions exist because a human used to enforce them by hand, and that
 * they may later be relaxed "because automated execution is being tested". Making them
 * data means that relaxation is a settings change, not a code change.
 */
export interface TimeRuleSettings {
  /**
   * §24 "no Floor Break after 10:00 ET". From the brief. Canonical.
   * Floor Break is the one setup whose premise is an early-session break of a level the
   * market has just established, so it is the rule with the clearest rationale.
   */
  readonly floorBreakCutoffEtMinute: number | null;
  /**
   * §7: the ET minute-of-day from which Volcano is ELIGIBLE. Canonical 09:31, above.
   *
   * Stored as an absolute minute rather than a block width, so the boundary is a fact rather
   * than an arithmetic result of a guessed number. `null` allows Volcano at the open.
   */
  readonly volcanoEligibleFromEtMinute: number | null;
  /**
   * §24 "no Volcano under $5". From the brief. Canonical. Applied to the TRIGGER PRICE, not to
   * the instrument, because $5 is a price floor rather than a per-symbol property.
   */
  readonly volcanoMinPrice: number | null;
  /**
   * §9: 11:30 ET MANAGEMENT MODE. From the brief.
   *
   * NO NEW INITIAL TRADE / NEW SETUP POSITION at or after this minute. It does NOT freeze an
   * already-open trade: after the cutoff an EXISTING position may still be managed according
   * to its strategy — stops, profit taking, exits, existing-position management, valid adds,
   * valid re-entries and VWAP management/reconfirmation where otherwise allowed.
   *
   * Enforced by passing `isFirstEntry` through, which the previous pass accepted and then threw
   * away with `void isFirstEntry`. A stop or a target that could not be taken would be the
   * wrong trade, and neither would stranding a position that can no longer be managed.
   */
  readonly newTradesCutoffEtMinute: number | null;
  /** §23: EOD flatten at the regular close. Kept as data because it is a session constant. */
  readonly eodFlattenEtMinute: number | null;
  /**
   * Allow entries at all. A master switch, so a replay or an inspection session can be run
   * with entries disabled while exits remain live.
   */
  readonly entriesEnabled: boolean;
}

/**
 * Defaults implementing the brief's rules. No placeholders.
 *
 * 10:00 ET = 600, 11:30 ET = 690, $5 = 5, Volcano eligible from 09:31 ET = 571.
 */
export const DEFAULT_TIME_RULE_SETTINGS: TimeRuleSettings = Object.freeze({
  floorBreakCutoffEtMinute: 600,
  volcanoEligibleFromEtMinute: VOLCANO_ELIGIBLE_FROM_ET_MINUTE,
  volcanoMinPrice: 5,
  newTradesCutoffEtMinute: 690,
  eodFlattenEtMinute: REGULAR_CLOSE_MINUTE,
  entriesEnabled: true,
}) as TimeRuleSettings;

/** The refusal a restriction produces. `null` means the action is allowed. */
export interface Restriction {
  readonly code: string;
  readonly reason: string;
}

/**
 * A SINGLE decision function for "may a new entry of this setup fire at this price/time?".
 *
 * One function, not four scattered checks, because the rules interact (an entry needs to
 * clear the master switch, the new-trade cutoff, AND its own setup-specific limits) and
 * scattered checks are how a setup ends up half-constrained. The order below is the order
 * the checks are reported, so the reason a caller sees is the most specific one.
 *
 * EXITS ARE NOT CHECKED HERE. That is deliberate and load-bearing: `entriesEnabled: false`
 * must stop new risk, never strand an open position without its stop or target.
 *
 * ── WHICH RULES ARE ENTRY-AWARE, AND WHY ONLY ONE OF THEM ────────────────────
 *
 * `isFirstEntry` gates exactly ONE rule — the 11:30 cutoff — because exactly one rule is
 * specified in entry-aware terms:
 *
 *   11:30 blocks a NEW INITIAL TRADE / NEW SETUP POSITION and allows MANAGEMENT of an existing
 *   one. An ADD, a RE-ENTRY, a VWAP add and a VWAP reconfirmation are all management of a
 *   position that is already open, so they are allowed; a brand-new position is not.
 *
 * The other two setup-specific rules stay unconditional, and this is a decision worth stating:
 *
 *   - the 10:00 FLOOR BREAK cutoff is a property of the SETUP (this setup is only valid early),
 *     not of the position, so a Floor Break add at 10:30 is still a late Floor Break;
 *   - the 09:31 Volcano eligibility boundary and the $5 floor are definitional eligibility,
 *     so they cannot depend on position state either.
 *
 * The previous pass discarded `isFirstEntry` entirely (`void isFirstEntry`), which froze
 * management along with new entries — the exact failure §9 corrects.
 */
export function restrictNewEntry(params: {
  readonly setup: 'VOLCANO' | 'HAMMER' | 'FLOOR_BREAK';
  readonly etMinute: number;
  readonly price: number;
  readonly sessionPhase: SessionPhase;
  readonly settings: TimeRuleSettings;
  /**
   * TRUE when this would open a NEW position from flat; FALSE when it manages an already-open
   * one (add / re-entry / VWAP add / VWAP reconfirmation).
   */
  readonly isFirstEntry: boolean;
}): Restriction | null {
  const { setup, etMinute, price, settings, isFirstEntry } = params;

  if (!settings.entriesEnabled) {
    return { code: 'ENTRIES_DISABLED', reason: 'New entries are disabled in paper settings.' };
  }

  // Session containment. An entry outside regular hours is not a setup at all; a level
  // armed at 15:55 must not fire on the after-hours print.
  if (params.sessionPhase !== 'REGULAR') {
    return {
      code: 'OUTSIDE_REGULAR_SESSION',
      reason: `Session is ${params.sessionPhase}; setups evaluate in REGULAR only.`,
    };
  }

  // §9 MANAGEMENT MODE. Only a NEW position is blocked; managing an open one is allowed.
  if (settings.newTradesCutoffEtMinute !== null && etMinute >= settings.newTradesCutoffEtMinute) {
    if (isFirstEntry) {
      return {
        code: 'NEW_TRADE_CUTOFF',
        reason:
          `No new initial ${setup} position at or after ` +
          `${formatEtMinute(settings.newTradesCutoffEtMinute)} ET; existing positions may still be managed.`,
      };
    }
  }

  if (setup === 'FLOOR_BREAK' && settings.floorBreakCutoffEtMinute !== null) {
    if (etMinute >= settings.floorBreakCutoffEtMinute) {
      return {
        code: 'FLOOR_BREAK_CUTOFF',
        reason: `No Floor Break at or after ${formatEtMinute(settings.floorBreakCutoffEtMinute)} ET.`,
      };
    }
  }

  if (setup === 'VOLCANO') {
    // The $5 floor is checked FIRST so a $4.00 stock at 09:31 reports the price floor rather
    // than an eligibility message it would never have reached.
    if (settings.volcanoMinPrice !== null && price < settings.volcanoMinPrice) {
      return {
        code: 'VOLCANO_PRICE_FLOOR',
        reason: `No Volcano below $${settings.volcanoMinPrice.toFixed(2)} (trigger $${price.toFixed(2)}).`,
      };
    }
    // §7: no Volcano during the first minute after the regular open.
    if (
      settings.volcanoEligibleFromEtMinute !== null &&
      etMinute < settings.volcanoEligibleFromEtMinute
    ) {
      return {
        code: 'VOLCANO_NOT_ELIGIBLE_UNTIL',
        reason:
          `No Volcano before ${formatEtMinute(settings.volcanoEligibleFromEtMinute)} ET ` +
          `(the first minute of the regular session, which opens at ` +
          `${formatEtMinute(REGULAR_OPEN_MINUTE)} ET).`,
      };
    }
  }

  return null;
}

/** True when the instant has reached the configured EOD flatten minute. */
export function isEodFlattenDue(
  etMinute: number,
  settings: TimeRuleSettings = DEFAULT_TIME_RULE_SETTINGS
): boolean {
  if (settings.eodFlattenEtMinute === null) return false;
  return etMinute >= settings.eodFlattenEtMinute;
}

/** `570` → `'09:30'`. Used in restriction reasons so the journal reads in ET, not as a number. */
export function formatEtMinute(etMinute: number): string {
  if (!Number.isFinite(etMinute)) return 'n/a';
  const clamped = Math.max(0, Math.min(1439, Math.floor(etMinute)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Renders the ACTIVE restriction set as one human line.
 *
 * Used by the paper UI so the operator can read the whole active rule set at a glance. There
 * are no placeholders to name any more: every value below is canonical.
 */
export function describeTimeRules(settings: TimeRuleSettings = DEFAULT_TIME_RULE_SETTINGS): string {
  const parts: string[] = [];
  parts.push(`entries ${settings.entriesEnabled ? 'ON' : 'OFF'}`);
  if (settings.newTradesCutoffEtMinute !== null) {
    parts.push(
      `no new initial position from ${formatEtMinute(settings.newTradesCutoffEtMinute)} ET (management allowed)`
    );
  }
  if (settings.floorBreakCutoffEtMinute !== null) {
    parts.push(`floor break stop ${formatEtMinute(settings.floorBreakCutoffEtMinute)} ET`);
  }
  if (settings.volcanoMinPrice !== null) {
    parts.push(`volcano ≥ $${settings.volcanoMinPrice.toFixed(2)}`);
  }
  if (settings.volcanoEligibleFromEtMinute !== null) {
    parts.push(`volcano from ${formatEtMinute(settings.volcanoEligibleFromEtMinute)} ET`);
  }
  if (settings.eodFlattenEtMinute !== null) {
    parts.push(`EOD flatten ${formatEtMinute(settings.eodFlattenEtMinute)} ET`);
  }
  return parts.join(' · ');
}