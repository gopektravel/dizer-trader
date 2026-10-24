import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DECISION_LOG_LIMIT,
  DecisionLog,
  MIN_DECISION_LOG_LIMIT,
} from '../DecisionLog';
import type { DecisionOutcome, DecisionRecord } from '../types';

function record(
  sequence: number,
  overrides: Partial<DecisionRecord> = {},
): DecisionRecord {
  return {
    sequence,
    strategyId: 'a',
    symbol: 'AAPL',
    atMs: 1_700_000_000_000 + sequence,
    outcome: 'SIGNAL' as DecisionOutcome,
    reason: 'SIGNAL_RETURNED',
    ...overrides,
  };
}

describe('DecisionLog', () => {
  it('D1 starts empty and reports its capacity', () => {
    const log = new DecisionLog();
    expect(log.size).toBe(0);
    expect(log.all()).toEqual([]);
    expect(log.limit).toBe(DEFAULT_DECISION_LOG_LIMIT);
  });

  it('D2 preserves append order', () => {
    const log = new DecisionLog();
    log.append(record(1));
    log.append(record(2));
    log.append(record(3));
    expect(log.all().map((entry) => entry.sequence)).toEqual([1, 2, 3]);
  });

  it('D3 evicts the oldest records once the bound is exceeded', () => {
    const log = new DecisionLog(3);
    for (let index = 1; index <= 6; index += 1) log.append(record(index));
    expect(log.size).toBe(3);
    expect(log.all().map((entry) => entry.sequence)).toEqual([4, 5, 6]);
  });

  it('D4 never exceeds its bound, even with a single large append burst', () => {
    const log = new DecisionLog(10);
    for (let index = 1; index <= 250; index += 1) log.append(record(index));
    expect(log.size).toBe(10);
    expect(log.all()[0].sequence).toBe(241);
    expect(log.all()[9].sequence).toBe(250);
  });

  it('D5 capacity can never fall below one', () => {
    expect(new DecisionLog(0).limit).toBe(MIN_DECISION_LOG_LIMIT);
    expect(new DecisionLog(-5).limit).toBe(MIN_DECISION_LOG_LIMIT);
    expect(new DecisionLog(Number.NaN).limit).toBe(DEFAULT_DECISION_LOG_LIMIT);
    expect(new DecisionLog(Number.POSITIVE_INFINITY).limit).toBe(DEFAULT_DECISION_LOG_LIMIT);

    const fractional = new DecisionLog(4.9);
    expect(fractional.limit).toBe(4);
  });

  it('D6 a capacity of one keeps exactly the newest record', () => {
    const log = new DecisionLog(1);
    log.append(record(1));
    log.append(record(2));
    expect(log.size).toBe(1);
    expect(log.all()[0].sequence).toBe(2);
  });

  it('D7 stored records are frozen, so logged history cannot be rewritten', () => {
    const log = new DecisionLog();
    log.append(record(1));
    const stored = log.all()[0];
    expect(Object.isFrozen(stored)).toBe(true);
    expect(() => {
      (stored as { outcome: DecisionOutcome }).outcome = 'SKIPPED_ERROR';
    }).toThrow(TypeError);
    expect(log.all()[0].outcome).toBe('SIGNAL');
  });

  it('D8 append does not retain a reference to the caller record object', () => {
    const log = new DecisionLog();
    const source = record(1);
    log.append(source);
    expect(log.all()[0]).not.toBe(source);
  });

  it('D9 all() returns a copy that cannot mutate the log', () => {
    const log = new DecisionLog();
    log.append(record(1));

    const snapshot = log.all();
    snapshot.push(record(2));
    snapshot[0] = record(99);

    expect(snapshot).toHaveLength(2);
    expect(log.size).toBe(1);
    expect(log.all()[0].sequence).toBe(1);
    expect(log.all()[0].strategyId).toBe('a');
  });

  it('D10 filterBy matches every provided field and returns a copy', () => {
    const log = new DecisionLog();
    log.append(record(1, { strategyId: 'a', symbol: 'AAPL', outcome: 'SIGNAL' }));
    log.append(record(2, { strategyId: 'a', symbol: 'MSFT', outcome: 'NO_SIGNAL' }));
    log.append(record(3, { strategyId: 'b', symbol: 'AAPL', outcome: 'SKIPPED_STALE' }));
    log.append(record(4, { strategyId: 'b', symbol: 'AAPL', outcome: 'SKIPPED_INVALID' }));

    expect(log.filterBy({}).map((entry) => entry.sequence)).toEqual([1, 2, 3, 4]);
    expect(log.filterBy({ strategyId: 'a' }).map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(log.filterBy({ symbol: 'AAPL' }).map((entry) => entry.sequence)).toEqual([1, 3, 4]);
    expect(log.filterBy({ outcome: 'SKIPPED_STALE' }).map((entry) => entry.sequence)).toEqual([3]);
    expect(
      log
        .filterBy({ strategyId: 'b', symbol: 'AAPL', outcome: 'SKIPPED_INVALID' })
        .map((entry) => entry.sequence),
    ).toEqual([4]);
    expect(log.filterBy({ strategyId: 'missing' })).toEqual([]);

    const filtered = log.filterBy({ strategyId: 'a' });
    filtered.pop();
    expect(log.filterBy({ strategyId: 'a' })).toHaveLength(2);
  });

  it('D11 outcomes() lists distinct outcomes in first-seen order', () => {
    const log = new DecisionLog();
    log.append(record(1, { outcome: 'SKIPPED_ERROR' }));
    log.append(record(2, { outcome: 'SIGNAL' }));
    log.append(record(3, { outcome: 'SKIPPED_ERROR' }));
    expect(log.outcomes()).toEqual(['SKIPPED_ERROR', 'SIGNAL']);
  });

  it('D12 clear() empties the log but keeps the capacity', () => {
    const log = new DecisionLog(7);
    log.append(record(1));
    log.clear();
    expect(log.size).toBe(0);
    expect(log.all()).toEqual([]);
    expect(log.limit).toBe(7);

    log.append(record(2));
    expect(log.all().map((entry) => entry.sequence)).toEqual([2]);
  });

  it('D13 the log does not rewrite stored records when capacity shrinks the set', () => {
    const log = new DecisionLog(2);
    const source = record(1);
    log.append(source);
    log.append(record(2));
    log.append(record(3));

    // The caller-supplied object is never retained, frozen or mutated.
    expect(Object.isFrozen(source)).toBe(false);
    expect(source.outcome).toBe('SIGNAL');

    expect(log.all().some((entry) => entry === source)).toBe(false);
    expect(log.all().every((entry) => Object.isFrozen(entry))).toBe(true);
    expect(log.all().map((entry) => entry.sequence)).toEqual([2, 3]);
  });

  it('D14 appending an already-frozen record does not double-freeze or copy', () => {
    const log = new DecisionLog();
    const frozen = Object.freeze(record(1));
    log.append(frozen);
    expect(log.all()[0]).toBe(frozen);
  });
});