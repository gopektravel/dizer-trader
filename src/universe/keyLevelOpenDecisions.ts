/**
 * Paper Party — OPEN STRATEGY / PRODUCT DECISIONS (declaration only, NO behaviour)
 *
 * ════════════════════════════════════════════════════════════════════════════════
 * WHY THIS FILE EXISTS
 * ════════════════════════════════════════════════════════════════════════════════
 *
 * Some questions in the strategy domain are genuinely NOT DECIDED. When a question is
 * unresolved, the failure mode is not a missing feature — it is a plausible-looking default
 * written by whoever happened to be holding the keyboard. A default is a decision, and an
 * unasked decision is invisible: it ships, it affects real behaviour, and nobody can tell
 * it apart from a requirement.
 *
 * So an unresolved question is recorded HERE, as a named type plus a value that says
 * `UNDECIDED`, and the domain is built so that the unresolved question CANNOT be answered
 * by accident:
 *
 *   - The value is `'UNDECIDED'`. It is not a default behaviour that happens to be
 *     permissive or restrictive; it is an explicit statement that no answer exists.
 *   - NO module branches on these values. There is no `if (decision === ...)`, no default
 *     arm, no fallback path, because any of those would be the decision being invented.
 *   - The candidate options are recorded so the trade-offs stay visible, NOT so one of them
 *     can be picked by whoever reads this first.
 *
 * ════════════════════════════════════════════════════════════════════════════════
 * HOW TO CLOSE ONE OF THESE
 * ════════════════════════════════════════════════════════════════════════════════
 *
 * 1. Get an explicit answer from the product owner. Not an inference from how the rest of
 *    the app happens to behave.
 * 2. Change the constant to the chosen option and delete the others, so a stale option
 *    cannot be revived later by accident.
 * 3. Implement the behaviour, with tests, in the module that owns the effect.
 * 4. Remove this entry from this file. A closed decision that stays here reads as open.
 */

/**
 * SHORT AVAILABILITY — WHAT SHOULD HAPPEN WHEN A SETUP WOULD REQUIRE SHORT EXECUTION BUT
 * NO SHARES ARE AVAILABLE TO SHORT?
 *
 * THE PRODUCT BEHAVIOUR IS NOT LOCKED. No answer has been given, so none is implemented.
 * Until it is, the two permission dimensions on a key level are purely declarative: a
 * level may be armed with `SHORT` direction permission and the system still has no defined
 * behaviour for a short it cannot place. Nothing in this repository resolves that, and
 * nothing may be read as resolving it.
 *
 * THE CANDIDATE OPTIONS, RECORDED SO THE TRADE-OFFS STAY VISIBLE:
 *
 *   PREVENT_SHORT_ARMING
 *       Refuse to arm a level whose direction permission includes `SHORT` while the symbol
 *       cannot be shorted. Makes the constraint visible at configuration time.
 *       Cost: the user cannot pre-arm a level for a symbol that later becomes shortable,
 *       and the store would need to know borrow availability to validate a level.
 *
 *   AUTO_DISABLE_SHORT
 *       Allow the arm, then silently narrow the effective direction permission to `LONG`.
 *       Cost: the level the user armed is not the level that runs. A setup can stop
 *       qualifying for a reason that is invisible at the level, which is exactly the class
 *       of surprise the two independent permission dimensions exist to avoid.
 *
 *   MONITOR_ONLY_BLOCK_EXECUTION
 *       Keep the level armed and keep detecting, but refuse the entry and say why.
 *       Cost: detection continues to consume resources for a level that can never trade,
 *       and the user's decision to arm it has no effect they can observe.
 *
 * The right answer may also be a combination, a borrow-availability check with a retry, or
 * something not listed here. That is precisely why nothing is implemented: the option set
 * is illustrative, not a menu to be chosen from by default.
 */
export type ShortAvailabilityDecision =
  /** Refuse to arm a `SHORT`-permitted level on a symbol that cannot be shorted. */
  | 'PREVENT_SHORT_ARMING'
  /** Arm as normal, then narrow the effective direction to `LONG` automatically. */
  | 'AUTO_DISABLE_SHORT'
  /** Keep arming and detecting; refuse only the entry, with a stated reason. */
  | 'MONITOR_ONLY_BLOCK_EXECUTION'
  /** No answer has been given. Nothing may be implemented on the strength of this. */
  | 'UNDECIDED';

/**
 * The current answer to the SHORT AVAILABILITY question.
 *
 * `UNDECIDED` is the ONLY correct value today. Changing it is the moment the product
 * decision gets made, and it must be accompanied by the behaviour it names and by tests
 * for that behaviour — the constant alone decides nothing.
 */
export const SHORT_AVAILABILITY_DECISION: ShortAvailabilityDecision = 'UNDECIDED';

/**
 * A one-line restatement of the open question, for a surface that must show that the system
 * knows it does not know. Long enough to be unambiguous, short enough for a status row.
 */
export const SHORT_AVAILABILITY_QUESTION =
  'Behaviour when a setup requires SHORT execution and no shares are available to short is NOT LOCKED.';

/**
 * Every open decision, as data.
 *
 * A surface may render this to show that the unresolved question is a KNOWN unknown rather
 * than an oversight. It carries no behaviour, and adding an entry here must never come with
 * an implementation: the two are separate acts.
 */
export interface OpenStrategyDecision {
  readonly id: string;
  readonly question: string;
  readonly decision: 'UNDECIDED';
}

export const OPEN_STRATEGY_DECISIONS: readonly OpenStrategyDecision[] = Object.freeze([
  Object.freeze({
    id: 'SHORT_AVAILABILITY',
    question: SHORT_AVAILABILITY_QUESTION,
    decision: 'UNDECIDED' as const,
  }),
]);
