/**
 * Paper Party — TIME RULES, tested at their exact boundaries.
 *
 * Every rule in this file has a boundary MINUTE, and a boundary is where a rule actually lives
 * or dies. "No Volcano in the first minute after the open" is a true statement about 09:30:59
 * and a false one about 09:31:00, and an off-by-one in either direction is invisible in
 * production until a real trade is missed or a real rule is broken. So each rule is asserted on
 * BOTH sides of its boundary, and the boundary itself is asserted as a constant.
 *
 * THE FOUR CANONICAL MOMENTS, all America/New_York:
 *
 *   09:31:00 ET  Volcano becomes eligible. The first minute after the 09:30:00 regular open is
 *                NOT eligible, so eligibility starts one minute later.
 *   10:00:00 ET  No Floor Break at or after.
 *   11:30:00 ET  Management mode: no NEW initial position, but an open one is still managed.
 *   16:00:00 ET  EOD flatten.
 *
 * Plus two setup conditions that are not times: the $5 Volcano price floor, and the fact that
 * the 10:00 Floor Break cutoff is NOT entry-aware.
 *
 * ── WHY `isFirstEntry` IS THE INTERESTING PARAMETER ────────────────────────────
 *
 * The 11:30 rule is the only one specified in terms of what kind of action it is rather than
 * when it happens. Passing `isFirstEntry: false` is how an add, a re-entry, a VWAP add or a
 * VWAP reconfirmation says "I am managing a position that already exists". The previous pass
 * accepted that flag and threw it away with `void isFirstEntry`, which froze management along
 * with new entries — stranding an open position with no path to its stop or target.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIME_RULE_SETTINGS,
  describeTimeRules,
  etMinutesOfDay,
  formatEtMinute,
  isEodFlattenDue,
  REGULAR_CLOSE_MINUTE,
  REGULAR_OPEN_MINUTE,
  restrictNewEntry,
  VOLCANO_ELIGIBLE_FROM_ET_MINUTE,
  type TimeRuleSettings,
} from '../timeRules';
import type { SessionPhase } from '../../indicators/session';

const OPEN = REGULAR_OPEN_MINUTE; // 570
const VOLCANO_FROM = VOLCANO_ELIGIBLE_FROM_ET_MINUTE; // 571
const FLOOR_BREAK_CUTOFF = 600; // 10:00
const NEW_TRADES_CUTOFF = 690; // 11:30
const EOD = REGULAR_CLOSE_MINUTE; // 960

/** Restricts nothing else, so a test can isolate one rule. */
const BASE: TimeRuleSettings = DEFAULT_TIME_RULE_SETTINGS;

function allow(
  setup: 'VOLCANO' | 'HAMMER' | 'FLOOR_BREAK',
  etMinute: number,
  options: {
    price?: number;
    isFirstEntry?: boolean;
    settings?: TimeRuleSettings;
    sessionPhase?: SessionPhase;
  } = {}
) {
  return restrictNewEntry({
    setup,
    etMinute,
    price: options.price ?? 100,
    sessionPhase: options.sessionPhase ?? 'REGULAR',
    settings: options.settings ?? BASE,
    isFirstEntry: options.isFirstEntry ?? true,
  });
}

describe('the canonical constants are the canonical numbers', () => {
  it('the regular open is 09:30 ET as a minute-of-day', () => {
    expect(OPEN).toBe(570);
    expect(formatEtMinute(OPEN)).toBe('09:30');
  });

  it('Volcano eligibility is the open PLUS ONE MINUTE — not an invented block width', () => {
    // The previous pass stored `volcanoOpenBlockMinutes = 5` marked `[PLACEHOLDER]`. The rule
    // is "no Volcano during the FIRST MINUTE after the open", so the constant must be open + 1.
    // If someone reintroduces a block width, this fails.
    expect(VOLCANO_FROM).toBe(OPEN + 1);
    expect(VOLCANO_FROM).toBe(571);
    expect(formatEtMinute(VOLCANO_FROM)).toBe('09:31');
  });

  it('the defaults carry the canonical values, not approximations', () => {
    expect(DEFAULT_TIME_RULE_SETTINGS.volcanoEligibleFromEtMinute).toBe(571);
    expect(DEFAULT_TIME_RULE_SETTINGS.floorBreakCutoffEtMinute).toBe(FLOOR_BREAK_CUTOFF);
    expect(DEFAULT_TIME_RULE_SETTINGS.newTradesCutoffEtMinute).toBe(NEW_TRADES_CUTOFF);
    expect(DEFAULT_TIME_RULE_SETTINGS.volcanoMinPrice).toBe(5);
    expect(DEFAULT_TIME_RULE_SETTINGS.eodFlattenEtMinute).toBe(EOD);
    expect(DEFAULT_TIME_RULE_SETTINGS.entriesEnabled).toBe(true);
  });

  it('the settings object is frozen, so a rule cannot drift at runtime', () => {
    expect(Object.isFrozen(DEFAULT_TIME_RULE_SETTINGS)).toBe(true);
  });
});

describe('VOLCANO — eligible from 09:31:00 ET, and the boundary to the second', () => {
  it('V1: 09:29:59 ET is NOT eligible', () => {
    // One minute before the open.
    const restriction = allow('VOLCANO', etMinutesOfDay(9, 29));
    expect(restriction?.code).toBe('VOLCANO_NOT_ELIGIBLE_UNTIL');
  });

  it('V2: 09:30:00 ET — the open minute itself — is NOT eligible', () => {
    const restriction = allow('VOLCANO', etMinutesOfDay(9, 30));
    expect(restriction?.code).toBe('VOLCANO_NOT_ELIGIBLE_UNTIL');
    expect(restriction?.reason).toContain('09:31');
  });

  it('V3: 09:30:59 ET is STILL NOT eligible', () => {
    // The whole point of the one-minute rule: the open MINUTE is out, not just the open
    // instant. 09:30:59 falls in minute 570, which is the open minute.
    const restriction = allow('VOLCANO', etMinutesOfDay(9, 30));
    expect(etMinutesOfDay(9, 30)).toBe(OPEN);
    expect(restriction).not.toBeNull();
  });

  it('V4: 09:31:00 ET IS eligible', () => {
    expect(allow('VOLCANO', etMinutesOfDay(9, 31))).toBeNull();
  });

  it('V5: the whole first minute after the open is blocked, minute by minute', () => {
    // Every minute from the open through 09:30 is refused; the very next minute is allowed.
    for (let m = OPEN; m < VOLCANO_FROM; m += 1) {
      expect(allow('VOLCANO', m)?.code).toBe('VOLCANO_NOT_ELIGIBLE_UNTIL');
    }
    expect(allow('VOLCANO', VOLCANO_FROM)).toBeNull();
  });

  it('V6: the boundary is minute-granular and matches the canonical rule at every second', () => {
    // The engine evaluates whole minutes, so the assertions above are the complete statement
    // of the rule. What must NOT happen is a rule that only blocks the exact open instant:
    // a test that passed at 09:30:00 while allowing 09:30:45 would still satisfy a naive
    // reading of "no Volcano at the open", and would be wrong.
    expect(allow('VOLCANO', OPEN)).not.toBeNull();
    expect(allow('VOLCANO', VOLCANO_FROM)).toBeNull();
  });

  it('V7: a pre-open minute is not "just before eligible" — it is simply ineligible', () => {
    for (const minute of [0, 300, 480, 540, 569]) {
      expect(allow('VOLCANO', minute)?.code).toBe('VOLCANO_NOT_ELIGIBLE_UNTIL');
    }
  });

  it('V8: the $5 price floor is INDEPENDENT of the 09:31 boundary', () => {
    // A $6 stock is eligible at 09:31 but a $4.99 stock never is. Collapsing these would let
    // the eligibility rule start at 09:31 for cheap instruments or block expensive ones.
    expect(allow('VOLCANO', VOLCANO_FROM, { price: 4.99 })?.code).toBe('VOLCANO_PRICE_FLOOR');
    expect(allow('VOLCANO', VOLCANO_FROM, { price: 5 })).toBeNull();
    expect(allow('VOLCANO', VOLCANO_FROM, { price: 6 })).toBeNull();
    // ...and a $4.99 stock reports the PRICE floor even at 09:30, because the price check
    // runs first: it is the more specific reason.
    expect(allow('VOLCANO', OPEN, { price: 4.99 })?.code).toBe('VOLCANO_PRICE_FLOOR');
  });

  it('V9: an operator may disable the boundary entirely, which is a SETTINGS change', () => {
    const openOk: TimeRuleSettings = { ...BASE, volcanoEligibleFromEtMinute: null };
    expect(allow('VOLCANO', OPEN, { settings: openOk })).toBeNull();
  });

  it('V10: the rule applies to MANAGEMENT of a Volcano too, not only new entries', () => {
    // §7 restricts the SETUP, not the position state — a Volcano add at 09:30 is still a
    // Volcano add in the first minute.
    expect(allow('VOLCANO', OPEN, { isFirstEntry: false })?.code).toBe(
      'VOLCANO_NOT_ELIGIBLE_UNTIL'
    );
    expect(allow('VOLCANO', VOLCANO_FROM, { isFirstEntry: false })).toBeNull();
  });
});

describe('FLOOR BREAK — nothing at or after 10:00 ET', () => {
  it('F1: 09:59 ET is allowed', () => {
    expect(allow('FLOOR_BREAK', etMinutesOfDay(9, 59))).toBeNull();
  });

  it('F2: exactly 10:00:00 ET is REFUSED — the cutoff is inclusive', () => {
    // "At or after" is what the rule says. An exclusive cutoff would let a Floor Break fire
    // at exactly 10:00:00, which is the boundary the rule names.
    const restriction = allow('FLOOR_BREAK', FLOOR_BREAK_CUTOFF);
    expect(restriction?.code).toBe('FLOOR_BREAK_CUTOFF');
    expect(restriction?.reason).toContain('10:00');
  });

  it('F3: every minute at or after 10:00 is refused, through the close', () => {
    // Run as MANAGEMENT throughout, because the 11:30 new-trade cutoff would otherwise fire
    // first on the later minutes and mask which rule was actually being tested. That the
    // refusal survives as management is exactly F4's point.
    for (const minute of [FLOOR_BREAK_CUTOFF, 601, 700, 900, EOD]) {
      expect(allow('FLOOR_BREAK', minute, { isFirstEntry: false })?.code).toBe(
        'FLOOR_BREAK_CUTOFF'
      );
    }
  });

  it('F4: the cutoff is NOT entry-aware — a late Floor Break ADD is still a late Floor Break', () => {
    // The rule is a property of the SETUP (this setup is only valid early), not of the
    // position, so management cannot buy its way past it. This is the deliberate asymmetry
    // against the 11:30 rule, which IS entry-aware.
    expect(allow('FLOOR_BREAK', 700, { isFirstEntry: false })?.code).toBe('FLOOR_BREAK_CUTOFF');
  });

  it('F5: the cutoff does not leak onto the other two setups', () => {
    expect(allow('HAMMER', 700, { isFirstEntry: false })).toBeNull();
    expect(allow('VOLCANO', 700, { isFirstEntry: false })).toBeNull();
  });

  it('F6: an operator may disable the cutoff', () => {
    const relaxed: TimeRuleSettings = { ...BASE, floorBreakCutoffEtMinute: null };
    expect(allow('FLOOR_BREAK', 700, { isFirstEntry: false, settings: relaxed })).toBeNull();
  });
});

describe('11:30 ET — MANAGEMENT MODE, not a freeze', () => {
  it('T1: a NEW initial position at 11:30 is BLOCKED', () => {
    const restriction = allow('HAMMER', NEW_TRADES_CUTOFF, { isFirstEntry: true });
    expect(restriction?.code).toBe('NEW_TRADE_CUTOFF');
    expect(restriction?.reason).toContain('11:30');
    expect(restriction?.reason).toContain('may still be managed');
  });

  it('T2: 11:29 is allowed and 11:30 is not — the boundary is exact', () => {
    expect(allow('HAMMER', NEW_TRADES_CUTOFF - 1, { isFirstEntry: true })).toBeNull();
    expect(allow('HAMMER', NEW_TRADES_CUTOFF, { isFirstEntry: true })?.code).toBe('NEW_TRADE_CUTOFF');
  });

  it('T3: MANAGING an existing position after 11:30 is ALLOWED', () => {
    // This is the whole point of the rule and the thing the previous pass got wrong by
    // discarding `isFirstEntry`. Every management action passes `isFirstEntry: false`.
    for (const minute of [NEW_TRADES_CUTOFF, NEW_TRADES_CUTOFF + 1, 800, 959]) {
      expect(allow('HAMMER', minute, { isFirstEntry: false })).toBeNull();
      expect(allow('VOLCANO', minute, { isFirstEntry: false })).toBeNull();
    }
  });

  it('T4: the cutoff blocks ALL THREE setups for a new position', () => {
    for (const setup of ['VOLCANO', 'HAMMER', 'FLOOR_BREAK'] as const) {
      expect(allow(setup, NEW_TRADES_CUTOFF, { isFirstEntry: true })?.code).toBe(
        'NEW_TRADE_CUTOFF'
      );
    }
  });

  it('T5: an existing position is still governed by its own setup rules after 11:30', () => {
    // Management is allowed, but "allowed to manage" does not mean "the setup's own limits
    // are lifted". A Floor Break management action is still past the 10:00 cutoff, and a
    // $4 stock is still under the $5 floor.
    expect(allow('FLOOR_BREAK', 700, { isFirstEntry: false })?.code).toBe('FLOOR_BREAK_CUTOFF');
    expect(allow('VOLCANO', 700, { price: 4, isFirstEntry: false })?.code).toBe('VOLCANO_PRICE_FLOOR');
    expect(allow('VOLCANO', 700, { price: 100, isFirstEntry: false })).toBeNull();
  });

  it('T6: the 11:30 cutoff is reported BEFORE the setup-specific rules, being the more general', () => {
    // At 11:30 a Floor Break would fail for two reasons. The new-trade cutoff is reported
    // because it is the one the operator most needs to see first.
    expect(allow('FLOOR_BREAK', NEW_TRADES_CUTOFF, { isFirstEntry: true })?.code).toBe(
      'NEW_TRADE_CUTOFF'
    );
  });

  it('T7: an operator may move or disable the cutoff', () => {
    const later: TimeRuleSettings = { ...BASE, newTradesCutoffEtMinute: 800 };
    expect(allow('HAMMER', 700, { settings: later })).toBeNull();
    expect(allow('HAMMER', 800, { settings: later })?.code).toBe('NEW_TRADE_CUTOFF');

    const disabled: TimeRuleSettings = { ...BASE, newTradesCutoffEtMinute: null };
    expect(allow('HAMMER', 900, { settings: disabled })).toBeNull();
  });
});

describe('the master switch stops new risk and never strands an exit', () => {
  it('M1: `entriesEnabled: false` refuses every setup', () => {
    const off: TimeRuleSettings = { ...BASE, entriesEnabled: false };
    for (const setup of ['VOLCANO', 'HAMMER', 'FLOOR_BREAK'] as const) {
      expect(allow(setup, 700, { settings: off })?.code).toBe('ENTRIES_DISABLED');
    }
  });

  it('M2: it refuses management too — which is why it is not the way to stop trading', () => {
    const off: TimeRuleSettings = { ...BASE, entriesEnabled: false };
    expect(allow('HAMMER', 400, { isFirstEntry: false, settings: off })?.code).toBe(
      'ENTRIES_DISABLED'
    );
  });

  it('M3: it does NOT affect the EOD flatten, which is a different code path entirely', () => {
    // `isEodFlattenDue` takes no entries flag at all: an open position must always be able to
    // be flattened, including with entries switched off.
    const off: TimeRuleSettings = { ...BASE, entriesEnabled: false };
    expect(isEodFlattenDue(EOD, off)).toBe(true);
  });
});

describe('session containment', () => {
  it('S1: setups evaluate in REGULAR only', () => {
    // 700 with `isFirstEntry: false` so nothing but the session can refuse it. Every non-regular
    // phase is checked, because a rule that only excluded pre-market would still let a
    // after-hours print open a position.
    for (const phase of ['PRE_MARKET', 'AFTER_HOURS', 'CLOSED'] as const) {
      expect(allow('HAMMER', 700, { isFirstEntry: false, sessionPhase: phase })?.code).toBe(
        'OUTSIDE_REGULAR_SESSION'
      );
    }
    expect(allow('HAMMER', 700, { isFirstEntry: false, sessionPhase: 'REGULAR' })).toBeNull();
  });

  it('S2: containment is reported before any time rule', () => {
    // A pre-market bar at 09:00 fails on the session, not on the Volcano boundary, because the
    // setup is not being evaluated at all yet.
    expect(allow('VOLCANO', 540, { sessionPhase: 'PRE_MARKET' })?.code).toBe(
      'OUTSIDE_REGULAR_SESSION'
    );
    // Even a pre-market bar that satisfies every time rule is still refused — containment is
    // not a rule that a favourable time can satisfy.
    expect(allow('HAMMER', 700, { sessionPhase: 'AFTER_HOURS' })?.code).toBe(
      'OUTSIDE_REGULAR_SESSION'
    );
  });
});

describe('EOD flatten at 16:00 ET', () => {
  it('E1: due at exactly 16:00, not before', () => {
    expect(isEodFlattenDue(EOD - 1)).toBe(false);
    expect(isEodFlattenDue(EOD)).toBe(true);
  });

  it('E2: still due for every later minute', () => {
    expect(isEodFlattenDue(EOD + 1)).toBe(true);
    expect(isEodFlattenDue(1439)).toBe(true);
  });

  it('E3: 16:00 ET is the canonical regular close', () => {
    expect(EOD).toBe(960);
    expect(formatEtMinute(EOD)).toBe('16:00');
  });

  it('E4: an operator may disable it', () => {
    expect(isEodFlattenDue(EOD, { ...BASE, eodFlattenEtMinute: null })).toBe(false);
  });
});

describe('the rendered rule summary states the canonical values and no placeholders', () => {
  it('names every active rule', () => {
    const text = describeTimeRules();
    expect(text).toContain('entries ON');
    expect(text).toContain('09:31 ET');
    expect(text).toContain('10:00 ET');
    expect(text).toContain('11:30 ET');
    expect(text).toContain('16:00 ET');
    expect(text).toContain('$5.00');
  });

  it('says that 11:30 allows management, because that half of the rule is the easy one to lose', () => {
    expect(describeTimeRules()).toContain('management allowed');
  });

  it('contains no placeholder language — every value in this file is canonical', () => {
    expect(describeTimeRules().toLowerCase()).not.toContain('placeholder');
    expect(describeTimeRules().toLowerCase()).not.toContain('tbd');
    expect(describeTimeRules().toLowerCase()).not.toContain('guessed');
  });

  it('omits a rule that has been disabled, rather than printing a stale value', () => {
    const text = describeTimeRules({ ...BASE, floorBreakCutoffEtMinute: null });
    expect(text).not.toContain('floor break');
    expect(text).toContain('09:31 ET');
  });
});

describe('minute helpers', () => {
  it('formats minutes as ET wall-clock', () => {
    expect(formatEtMinute(0)).toBe('00:00');
    expect(formatEtMinute(OPEN)).toBe('09:30');
    expect(formatEtMinute(690)).toBe('11:30');
    expect(formatEtMinute(1439)).toBe('23:59');
  });

  it('clamps and refuses nonsense instead of printing it', () => {
    expect(formatEtMinute(-5)).toBe('00:00');
    expect(formatEtMinute(9999)).toBe('23:59');
    expect(formatEtMinute(NaN)).toBe('n/a');
    expect(formatEtMinute(600.9)).toBe('10:00');
  });

  it('builds a minute-of-day from ET hour and minute', () => {
    expect(etMinutesOfDay(9, 30)).toBe(570);
    expect(etMinutesOfDay(16, 0)).toBe(960);
    expect(etMinutesOfDay(0, 0)).toBe(0);
  });
});
