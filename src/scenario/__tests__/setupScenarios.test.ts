/**
 * Paper Party — SETUP + SHARED-RISK SCENARIOS against the REAL engine.
 *
 * These tests do not re-implement the strategies and do not stub the engine. Each scenario is
 * replayed through `ScenarioRunner` into a fresh `PaperExecutionEngine`, and the assertions read
 * the journal the engine itself wrote. The point is narrow and deliberate: prove that the
 * APPROVED rules produce the expected event, quantity, remaining size, refusal code and stop
 * structure — and prove it with inputs available at each step's own instant.
 *
 * WHAT IS NOT PROVEN HERE
 *
 * Historical Level 2 and Time & Sales do not exist in this repository, so no scenario simulates
 * an "absorbing wall" or "wall consumption". The +4R/ADD special rule has no defined activation
 * condition in the strategy documents, so no scenario encodes one. Both are reported BLOCKED in
 * `docs/dev-reports/BETA_SETUP_VALIDATION_REPORT.md` rather than asserted here.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCENARIO_LAB_THRESHOLDS,
  ScenarioRunner,
  type ScenarioLabConfig,
} from '../ScenarioLab';
import { SETUP_SCENARIOS } from '../setupScenarios';
import { ALL_SCENARIOS } from '../scenarios';
import { LAB_SCENARIOS, getGenericScenario } from '../labCatalog';
import { atEtMinute } from '../../paper/__tests__/fixtures';
import type { ExecutionEvent } from '../../paper/types';

const FIXED_NOW = atEtMinute(700);

function scenarioById(id: string) {
  const found = SETUP_SCENARIOS.find((s) => s.id === id);
  if (!found) throw new Error(`Unknown setup scenario: ${id}`);
  return found;
}

function run(id: string, config?: ScenarioLabConfig) {
  const runner = new ScenarioRunner(scenarioById(id), FIXED_NOW, config);
  runner.runAll();
  // Every `StepResult.events` is the engine's FULL cumulative journal, so read the LAST step
  // only: flattening every step would count the same event several times.
  const journal: readonly ExecutionEvent[] =
    runner.stepResults[runner.stepResults.length - 1]?.events ?? [];
  return { runner, result: runner.result(), journal };
}

function eventsOfKind(journal: readonly ExecutionEvent[], kind: string): ExecutionEvent[] {
  return journal.filter((e) => e.kind === kind);
}

function refusal(journal: readonly ExecutionEvent[], setup: string): ExecutionEvent | undefined {
  return journal.find((e) => e.kind === 'NO_TRADE' && e.setup === setup);
}

describe('setup scenarios — catalog wiring', () => {
  it('registers all 15 scenarios in both catalogs, with unique ids', () => {
    expect(SETUP_SCENARIOS).toHaveLength(15);
    expect(new Set(SETUP_SCENARIOS.map((s) => s.id)).size).toBe(SETUP_SCENARIOS.length);

    expect(ALL_SCENARIOS).toHaveLength(3 + SETUP_SCENARIOS.length);
    expect(LAB_SCENARIOS).toHaveLength(6 + SETUP_SCENARIOS.length);
    expect(new Set(LAB_SCENARIOS.map((s) => s.id)).size).toBe(LAB_SCENARIOS.length);

    for (const s of SETUP_SCENARIOS) {
      expect(ALL_SCENARIOS.some((g) => g.id === s.id), s.id).toBe(true);
      const option = LAB_SCENARIOS.find((o) => o.id === s.id);
      expect(option, s.id).toBeDefined();
      expect(option!.kind).toBe('generic');
      expect(option!.replay).toBe('steps');
      expect(option!.summary).toBe(s.description);
      // The panel loads generic scenarios through this lookup.
      expect(getGenericScenario(s.id).id).toBe(s.id);
    }
  });

  it('keeps the original three generic scenarios first, so index-based callers still work', () => {
    expect(ALL_SCENARIOS[0].id).toBe('hammer-entry-exit');
    expect(ALL_SCENARIOS[1].id).toBe('stale-feed-refusal');
    expect(ALL_SCENARIOS[2].id).toBe('eod-close');
  });

  it('runs every step in strictly increasing time order', () => {
    for (const s of SETUP_SCENARIOS) {
      for (let i = 1; i < s.steps.length; i += 1) {
        expect(s.steps[i].atMs, `${s.id} step ${i}`).toBeGreaterThan(s.steps[i - 1].atMs);
      }
    }
  });

  it('every setup scenario passes against the real engine', () => {
    for (const s of SETUP_SCENARIOS) {
      const { result } = run(s.id);
      const failed = result.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`);
      expect(result.pass, `${s.id}: ${failed.join('; ') || 'unknown failure'}`).toBe(true);
    }
  });

  it('simulates no Level 2 or Time & Sales evidence anywhere', () => {
    const forbidden = new Set([
      'level2_large_buyer',
      'level2_large_seller',
      'bullish_ts_pressure',
      'bearish_ts_pressure',
    ]);
    for (const s of SETUP_SCENARIOS) {
      const { journal } = run(s.id);
      for (const event of journal) {
        for (const conf of event.confirmations ?? []) {
          expect(forbidden.has(conf.id), `${s.id} fabricated ${conf.id}`).toBe(false);
        }
      }
    }
  });
});

describe('Volcano — opted-in LONG and each independent refusal', () => {
  it('opens a 50-share LONG with one 1-ATR stop at $100.09', () => {
    const { result, journal } = run('volcano-confirmed-long');
    expect(result.pass).toBe(true);
    expect(journal.map((e) => e.kind)).toEqual(['ENTRY']);

    const entry = journal[0];
    expect(entry.setup).toBe('VOLCANO');
    expect(entry.direction).toBe('LONG');
    expect(entry.quantity).toBe(50);
    expect(entry.remainingAfter).toBe(50);
    expect(entry.fillPrice).toBe(100.3);
    expect(entry.triggerPrice).toBe(100.3);
    expect(entry.atr).toBe(0.2);
    // The replay supplies the ATR, so the journal must say so rather than implying ATR(14)
    // was recomputed from the scripted bars.
    expect(entry.atrSource).toBe('INPUT_OVERRIDE');
    expect(entry.riskUSD).toBe(10);
    expect(entry.reasonCode).toBe('ENTRY_VOLCANO');
    expect(entry.atEt).toBe('10:00 ET');
    expect(entry.stopStructureAfter).toEqual([
      { kind: 'VOLCANO_ATR', quantity: 50, stopPrice: 100.09, active: true },
    ]);
    expect(entry.positionAfter?.quantity).toBe(50);
  });

  it.each([
    ['volcano-no-confirmation', 'NO_CONFIRMATION'],
    ['volcano-not-eligible-at-open', 'VOLCANO_NOT_ELIGIBLE_UNTIL'],
    ['volcano-price-floor', 'VOLCANO_PRICE_FLOOR'],
    ['volcano-new-trade-cutoff', 'NEW_TRADE_CUTOFF'],
  ])('%s refuses with %s and opens nothing', (id, code) => {
    const { result, journal } = run(id);
    expect(result.pass).toBe(true);
    expect(result.actualPosition).toBe('FLAT');
    expect(eventsOfKind(journal, 'ENTRY')).toHaveLength(0);
    expect(refusal(journal, 'VOLCANO')?.reasonCode).toBe(code);
  });

  it('11:30 ET blocks a NEW entry but not an ADD on an open position', () => {
    const { journal } = run('volcano-management-after-cutoff');
    expect(journal.map((e) => e.kind)).toEqual(['ENTRY', 'ADD']);

    const add = journal[1];
    expect(add.setup).toBe('VOLCANO');
    expect(add.direction).toBe('LONG');
    expect(add.quantity).toBe(50);
    expect(add.remainingAfter).toBe(100);
    expect(add.fillPrice).toBe(101.2);
    expect(add.reasonCode).toBe('ADD_VOLCANO');
    expect(add.atEt).toBe('11:40 ET');
    // 75% of the 100-share position is protected by the ADD's own 1-ATR leg; 25% keeps the
    // most protective pre-add stop. The original 50-share leg is retired, not deleted.
    expect(add.stopStructureAfter).toEqual([
      { kind: 'ADD_LONG_ATR', quantity: 75, stopPrice: 100.99, active: true },
      { kind: 'OLD_ATR', quantity: 25, stopPrice: 100.09, active: true },
      { kind: 'VOLCANO_ATR', quantity: 50, stopPrice: 100.09, active: false },
    ]);
  });
});

describe('Hammer — window expiry and the two-failed-attempt block', () => {
  it('refuses a rejection that completes on the fourth 2-minute candle', () => {
    const { result, journal } = run('hammer-window-expired');
    expect(result.pass).toBe(true);
    expect(result.actualPosition).toBe('FLAT');
    expect(eventsOfKind(journal, 'ENTRY')).toHaveLength(0);
    expect(journal.filter((e) => e.kind === 'NO_TRADE' && e.setup === 'HAMMER')).toHaveLength(1);
    expect(refusal(journal, 'HAMMER')?.reasonCode).toBe('WINDOW_EXPIRED_NO_REJECTION');
  });

  it('two stopped-out attempts block the third qualifying rejection', () => {
    const { result, journal } = run('hammer-failed-attempts-block');
    expect(result.pass).toBe(true);
    expect(result.actualPosition).toBe('FLAT');

    expect(journal.map((e) => e.kind)).toEqual([
      'ENTRY',
      'PARTIAL_STOP',
      'FULL_STOP',
      'ENTRY',
      'PARTIAL_STOP',
      'FULL_STOP',
      'NO_TRADE',
    ]);

    const [firstEntry, firstPartial, firstFull, secondEntry, secondPartial, secondFull, blocked] =
      journal;

    // Attempt 1: ATR stop at $100.01 below the $100.52 HOD stop.
    expect(firstEntry.quantity).toBe(50);
    expect(firstEntry.fillPrice).toBe(99.8);
    expect(firstEntry.stopStructureAfter).toEqual([
      { kind: 'HAMMER_ATR', quantity: 25, stopPrice: 100.01, active: true },
      { kind: 'HAMMER_HOD', quantity: 25, stopPrice: 100.52, active: true },
    ]);

    // Stop-out 1 is TWO legs: the ATR leg first, then the HOD leg. Only the first leg's
    // stop-out increments the failed-attempt counter (`stoppedSinceEntry` prevents a double).
    expect(firstPartial.quantity).toBe(25);
    expect(firstPartial.remainingAfter).toBe(25);
    expect(firstPartial.fillPrice).toBe(100.01);
    expect(firstFull.quantity).toBe(25);
    expect(firstFull.remainingAfter).toBe(0);
    expect(firstFull.fillPrice).toBe(100.52);

    // The full stop flattens the book, so attempt 2 is a fresh ENTRY (not a REENTRY) and the
    // HOD stop is re-derived from the new daily high, $100.70 + 2 ticks.
    expect(secondEntry.kind).toBe('ENTRY');
    expect(secondEntry.quantity).toBe(50);
    expect(secondEntry.stopStructureAfter).toEqual([
      { kind: 'HAMMER_ATR', quantity: 25, stopPrice: 100.01, active: true },
      { kind: 'HAMMER_HOD', quantity: 25, stopPrice: 100.72, active: true },
    ]);
    expect(secondPartial.quantity).toBe(25);
    expect(secondPartial.fillPrice).toBe(100.01);
    expect(secondFull.quantity).toBe(25);
    expect(secondFull.remainingAfter).toBe(0);
    expect(secondFull.fillPrice).toBe(100.72);

    // Attempt 3 qualifies identically, but the level has consumed both failed attempts.
    expect(blocked.setup).toBe('HAMMER');
    expect(blocked.direction).toBe('SHORT');
    expect(blocked.reasonCode).toBe('HAMMER_FAILED_ATTEMPTS_EXHAUSTED');
    expect(eventsOfKind(journal, 'ENTRY')).toHaveLength(2);
    expect(eventsOfKind(journal, 'FULL_STOP')).toHaveLength(2);
  });
});

describe('Floor Break — confirmed SHORT, refusals and the 2-add sequence limit', () => {
  it('opens a 50-share SHORT at 09:45 ET with a 1-ATR stop at $100.01', () => {
    const { result, journal } = run('floor-break-confirmed-short');
    expect(result.pass).toBe(true);
    expect(journal.map((e) => e.kind)).toEqual(['ENTRY']);

    const entry = journal[0];
    expect(entry.setup).toBe('FLOOR_BREAK');
    expect(entry.direction).toBe('SHORT');
    expect(entry.quantity).toBe(50);
    expect(entry.remainingAfter).toBe(50);
    expect(entry.fillPrice).toBe(99.8);
    expect(entry.reasonCode).toBe('ENTRY_FLOOR_BREAK');
    expect(entry.atEt).toBe('09:45 ET');
    expect(entry.stopStructureAfter).toEqual([
      { kind: 'FLOOR_BREAK_ATR', quantity: 50, stopPrice: 100.01, active: true },
    ]);
  });

  it.each([
    ['floor-break-no-confirmation', 'NO_CONFIRMATION'],
    ['floor-break-cutoff', 'FLOOR_BREAK_CUTOFF'],
  ])('%s refuses with %s and opens nothing', (id, code) => {
    const { result, journal } = run(id);
    expect(result.pass).toBe(true);
    expect(result.actualPosition).toBe('FLAT');
    expect(eventsOfKind(journal, 'ENTRY')).toHaveLength(0);
    expect(refusal(journal, 'FLOOR_BREAK')?.reasonCode).toBe(code);
  });

  it('accepts two adds and refuses the third with ADD_LIMIT_EXCEEDED', () => {
    const { result, journal } = run('floor-break-add-limit');
    expect(result.pass).toBe(true);

    const adds = eventsOfKind(journal, 'ADD');
    expect(adds).toHaveLength(2);
    expect(adds.map((e) => e.quantity)).toEqual([50, 50]);
    expect(adds.map((e) => e.remainingAfter)).toEqual([100, 150]);
    expect(adds.map((e) => e.reasonCode)).toEqual(['ADD_FLOOR_BREAK', 'ADD_FLOOR_BREAK']);
    expect(adds.map((e) => e.atEt)).toEqual(['09:50 ET', '09:55 ET']);

    // Second add: 75% of 150 = 112 shares on the NEW 1-ATR stop, 38 OLD shares at $100.01.
    expect(adds[1].stopStructureAfter).toEqual([
      { kind: 'ADD_SHORT_ATR', quantity: 112, stopPrice: 98.81, active: true },
      { kind: 'OLD_ATR', quantity: 38, stopPrice: 100.01, active: true },
      { kind: 'ADD_SHORT_ATR', quantity: 75, stopPrice: 99.51, active: false },
      { kind: 'OLD_ATR', quantity: 25, stopPrice: 100.01, active: false },
    ]);
    expect(adds[1].positionAfter?.quantity).toBe(150);

    const blocked = refusal(journal, 'FLOOR_BREAK');
    expect(blocked?.reasonCode).toBe('ADD_LIMIT_EXCEEDED');
    expect(blocked?.quantity).toBe(0);
    expect(result.actualPosition).toBe('SHORT');
  });
});

describe('Shared risk and exit rules', () => {
  it('takes 50% at +4R and 50% of the remainder at +10R', () => {
    const { result, journal } = run('shared-profit-targets-4r-10r');
    expect(result.pass).toBe(true);
    expect(journal.map((e) => e.kind)).toEqual(['ENTRY', 'TAKE_PROFIT_4R', 'TAKE_PROFIT_10R']);

    const [, tp4, tp10] = journal;
    expect(tp4.quantity).toBe(25);
    expect(tp4.remainingAfter).toBe(25);
    expect(tp4.fillPrice).toBe(101.1);
    expect(tp4.reasonCode).toBe('TAKE_PROFIT_4R');

    // 13 of the remaining 25 shares: round(25 / 2) = 13, leaving 12.
    expect(tp10.quantity).toBe(13);
    expect(tp10.remainingAfter).toBe(12);
    expect(tp10.fillPrice).toBe(104.3);
    expect(tp10.reasonCode).toBe('TAKE_PROFIT_10R');
    expect(tp10.positionAfter?.quantity).toBe(12);
    expect(tp10.stopStructureAfter).toEqual([
      { kind: 'VOLCANO_ATR', quantity: 12, stopPrice: 100.09, active: true },
    ]);
  });

  it('tightens a LONG stop with VWAP but never loosens it', () => {
    const { result, journal } = run('shared-vwap-trail-monotonic');
    expect(result.pass).toBe(true);
    // Two quotes were fed; only the tightening one produced an event.
    expect(journal.map((e) => e.kind)).toEqual(['ENTRY', 'STOP_TRAILED']);

    const trail = journal[1];
    expect(trail.stopStructureBefore).toEqual([
      { kind: 'VOLCANO_ATR', quantity: 50, stopPrice: 100.09, active: true },
    ]);
    expect(trail.stopStructureAfter).toEqual([
      { kind: 'VOLCANO_ATR', quantity: 50, stopPrice: 100.39, active: true },
    ]);
    expect(trail.positionAfter?.quantity).toBe(50);
  });

  it('trails both Hammer legs to the same VWAP stop, merges them, then exits the whole position', () => {
    const { result, journal } = run('shared-vwap-stop-merge');
    expect(result.pass).toBe(true);
    expect(journal.map((e) => e.kind)).toEqual([
      'ENTRY',
      'STOP_TRAILED',
      'STOP_MERGED',
      'FULL_STOP',
    ]);

    expect(journal[0].stopStructureAfter).toEqual([
      { kind: 'HAMMER_ATR', quantity: 25, stopPrice: 100.01, active: true },
      { kind: 'HAMMER_HOD', quantity: 25, stopPrice: 100.52, active: true },
    ]);

    // Both legs are trailed, still as two 25-share legs.
    expect(journal[1].stopStructureAfter).toEqual([
      { kind: 'HAMMER_ATR', quantity: 25, stopPrice: 99.71, active: true },
      { kind: 'HAMMER_HOD', quantity: 25, stopPrice: 99.71, active: true },
    ]);

    // The merge produces ONE active 50-share stop; the second leg is retired, not deleted.
    expect(journal[2].stopStructureAfter).toEqual([
      { kind: 'HAMMER_ATR', quantity: 50, stopPrice: 99.71, active: true },
      { kind: 'HAMMER_HOD', quantity: 0, stopPrice: 99.71, active: false },
    ]);
    // A merge changes protection only: it closes no shares.
    expect(journal[2].positionAfter?.quantity).toBe(50);
    expect(eventsOfKind(journal, 'PARTIAL_STOP')).toHaveLength(0);

    // The merged stop is a SINGLE 50-share leg, so hitting it exits the whole position in one
    // FULL_STOP rather than two 25-share partials.
    const fullStop = journal[3];
    expect(fullStop.kind).toBe('FULL_STOP');
    expect(fullStop.quantity).toBe(50);
    expect(fullStop.remainingAfter).toBe(0);
    expect(fullStop.hitStopPrice).toBe(99.71);
    expect(fullStop.stopStructureAfter?.every((s) => !s.active)).toBe(true);
    expect(result.actualPosition).toBe('FLAT');
    expect(eventsOfKind(journal, 'FULL_STOP')).toHaveLength(1);
  });
});

describe('experimental confirmation thresholds stay test-only', () => {
  it('are disabled in the shipping defaults', () => {
    expect(DEFAULT_SCENARIO_LAB_THRESHOLDS.enabled).toBe(false);
    expect(DEFAULT_SCENARIO_LAB_THRESHOLDS.normalThreshold).toBe(25);
    expect(DEFAULT_SCENARIO_LAB_THRESHOLDS.degradedThreshold).toBe(50);
    expect(DEFAULT_SCENARIO_LAB_THRESHOLDS.signalWeights).toEqual([25, 25, 25, 25]);

    const { result } = run('volcano-confirmed-long');
    expect(result.checks.some((c) => c.name.startsWith('confirmation threshold'))).toBe(false);
  });

  it('scores measured volume evidence, never the setup signal itself', () => {
    // vwap_break is the QUALIFYING signal for a Volcano, but it is not volume evidence, so the
    // experimental score is 0/25 and the experimental gate FAILS.
    const volcano = run('volcano-confirmed-long', {
      confirmationThresholds: { enabled: true },
    });
    const volcanoCheck = volcano.result.checks.find((c) =>
      c.name.startsWith('confirmation threshold')
    );
    expect(volcanoCheck?.detail).toContain('score 0/25');
    expect(volcanoCheck?.pass).toBe(false);
    expect(volcano.result.pass).toBe(false);

    // The Hammer fixture bars are classified by the PRODUCTION volume classifier, which marks
    // both Volume (interesting_volume) and RVOL (rising_rvol): 50/100, passing normal 25 and
    // degraded 50. This is a property of the fixture's real volume, not an invented rule.
    const mergeNormal = run('shared-vwap-stop-merge', {
      confirmationThresholds: { enabled: true },
    });
    const mergeDegraded = run('shared-vwap-stop-merge', {
      confirmationThresholds: { enabled: true, isDegraded: true },
    });
    expect(
      mergeNormal.result.checks.find((c) => c.name === 'confirmation threshold (normal)')?.detail
    ).toContain('score 50/25');
    expect(mergeNormal.result.pass).toBe(true);
    expect(
      mergeDegraded.result.checks.find((c) => c.name === 'confirmation threshold (degraded)')?.detail
    ).toContain('score 50/50');
    expect(mergeDegraded.result.pass).toBe(true);
  });
});
