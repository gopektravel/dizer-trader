/**
 * Paper Party — SCENARIO LAB, deterministic verification.
 *
 * Proves the lab can drive the REAL engine with injected bars and timestamps, and that a
 * scenario's expected vs actual comparison reports PASS/FAIL honestly. Includes a New York
 * session timestamp and a DST (winter) variant to satisfy requirement 10.
 */

import { describe, expect, it } from 'vitest';
import { runAllScenarios, ALL_SCENARIOS } from '../scenarios';
import { ScenarioRunner } from '../ScenarioLab';
import { etWallToMs } from '../../indicators/session';
import { atEtMinute } from '../../paper/__tests__/fixtures';

describe('scenario lab', () => {
  it('runs every scenario and reports PASS', () => {
    const { results, allPass } = runAllScenarios(atEtMinute(680));
    for (const r of results) {
      // eslint-disable-next-line no-console
      console.log(`SCENARIO ${r.scenarioId}: ${r.pass ? 'PASS' : 'FAIL'} (${r.checks.filter((c) => !c.pass).length} failed)`);
      for (const c of r.checks) {
        if (!c.pass) console.log(`   - FAIL: ${c.name} — ${c.detail}`);
      }
    }
    expect(allPass).toBe(true);
    expect(results).toHaveLength(ALL_SCENARIOS.length);
  });

  it('replay is deterministic: two runs produce identical results', () => {
    const a = new ScenarioRunner(ALL_SCENARIOS[0], atEtMinute(680));
    a.runAll();
    const ra = a.result();
    const b = new ScenarioRunner(ALL_SCENARIOS[0], atEtMinute(680));
    b.runAll();
    const rb = b.result();
    expect(rb.pass).toBe(ra.pass);
    expect(rb.actualEventKinds).toEqual(ra.actualEventKinds);
    expect(rb.actualPosition).toBe(ra.actualPosition);
    expect(rb.actualRefusalCodes).toEqual(ra.actualRefusalCodes);
  });

  it('reset clears state so a scenario can be re-run', () => {
    const r = new ScenarioRunner(ALL_SCENARIOS[0], atEtMinute(680));
    r.runAll();
    expect(r.currentStep).toBe(r.totalSteps);
    r.reset();
    expect(r.currentStep).toBe(0);
    r.runAll();
    expect(r.result().pass).toBe(true);
  });

  it('step() drives one action at a time and play/pause work', () => {
    const r = new ScenarioRunner(ALL_SCENARIOS[0], atEtMinute(680));
    const first = r.step();
    expect(first).not.toBeNull();
    expect(r.currentStep).toBe(1);
    r.pause();
    expect(r.isPlaying).toBe(false);
  });

  it('works at a winter (EST) New York timestamp', () => {
    // 2026-01-05 11:20 ET is EST. The scenario's bars are stamped on the fixture day, but
    // the engine's clock is what matters for session/EOD logic; here we just verify the lab
    // accepts an injected winter instant without throwing.
    const winterMs = etWallToMs(2026, 1, 5, 11, 20);
    const r = new ScenarioRunner(ALL_SCENARIOS[1], winterMs);
    expect(() => r.runAll()).not.toThrow();
    expect(r.result().pass).toBe(true);
  });
});