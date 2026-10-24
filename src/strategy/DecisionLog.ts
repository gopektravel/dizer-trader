import type { DecisionFilter, DecisionOutcome, DecisionRecord } from './types';

/** Default number of records retained before the oldest are evicted. */
export const DEFAULT_DECISION_LOG_LIMIT = 500;

/** Lower bound on the log capacity. */
export const MIN_DECISION_LOG_LIMIT = 1;

/**
 * Bounded, append-only, deterministic decision log.
 *
 * Ordering
 * --------
 * Records are stored and returned in append order, which is evaluation
 * *completion* order. Because `DecisionRecord.sequence` is a monotonic
 * counter assigned at append time, ordering is fully determined by the
 * sequence of calls and never by wall-clock time. Two engines fed the same
 * call sequence produce byte-identical logs.
 *
 * Eviction
 * --------
 * The log retains at most `limit` records. On overflow the *oldest* record is
 * dropped, so `all()[0]` is the oldest surviving record and `all()[n-1]` is the
 * newest. Eviction never reorders surviving records and never mutates them.
 *
 * Immutability
 * ------------
 * Records are shallow-frozen on append and `all()` / `filterBy()` return fresh
 * arrays, so callers cannot retroactively rewrite logged history. Records are
 * flat (all fields are primitives), so a shallow freeze is sufficient.
 *
 * This module holds no timestamps of its own, no timers and no I/O.
 */
export class DecisionLog {
  private readonly records: DecisionRecord[] = [];

  private capacity: number;

  constructor(limit: number = DEFAULT_DECISION_LOG_LIMIT) {
    this.capacity = DecisionLog.normalizeLimit(limit);
  }

  /** Maximum number of retained records. */
  get limit(): number {
    return this.capacity;
  }

  /** Number of retained records. */
  get size(): number {
    return this.records.length;
  }

  /**
   * Append a record, evicting the oldest if the log is full.
   *
   * The record is frozen before storage. Eviction uses a bulk `splice` when
   * more than one record needs to drop, so a single evaluation can never push
   * the log arbitrarily far over its bound.
   */
  append(record: DecisionRecord): void {
    const frozen = Object.isFrozen(record) ? record : Object.freeze({ ...record });
    this.records.push(frozen);

    const overflow = this.records.length - this.capacity;
    if (overflow > 0) {
      this.records.splice(0, overflow);
    }
  }

  /** All retained records, oldest first. The returned array is a copy. */
  all(): DecisionRecord[] {
    return this.records.slice();
  }

  /** Retained records matching every provided field, in append order. */
  filterBy(filter: DecisionFilter): DecisionRecord[] {
    const out: DecisionRecord[] = [];
    for (const record of this.records) {
      if (filter.strategyId !== undefined && record.strategyId !== filter.strategyId) continue;
      if (filter.symbol !== undefined && record.symbol !== filter.symbol) continue;
      if (filter.outcome !== undefined && record.outcome !== filter.outcome) continue;
      out.push(record);
    }
    return out;
  }

  /** Every distinct outcome currently retained, in first-seen order. */
  outcomes(): DecisionOutcome[] {
    const seen = new Set<DecisionOutcome>();
    const out: DecisionOutcome[] = [];
    for (const record of this.records) {
      if (!seen.has(record.outcome)) {
        seen.add(record.outcome);
        out.push(record.outcome);
      }
    }
    return out;
  }

  /** Drop every retained record. The capacity is unchanged. */
  clear(): void {
    this.records.length = 0;
  }

  /**
   * Capacity cannot be set below 1: a zero-capacity log would make every
   * decision unobservable, which defeats the purpose of logging at all.
   */
  private static normalizeLimit(limit: number): number {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) {
      return DEFAULT_DECISION_LOG_LIMIT;
    }
    const floored = Math.floor(limit);
    return floored < MIN_DECISION_LOG_LIMIT ? MIN_DECISION_LOG_LIMIT : floored;
  }
}