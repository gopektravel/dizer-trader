import { describe, expect, it } from 'vitest';
import { StrategyEngine } from '../StrategyEngine';
import type {
  EvaluationResult,
  StrategyContext,
  StrategyDefinition,
  StrategyInput,
  StrategySignal,
} from '../types';

/** Synthetic, fixed clock reading. Nothing in the engine may consult the wall clock. */
const T0 = 1_700_000_000_000;

interface SyntheticInput {
  bars: Array<{ close: number; nested: { label: string } }>;
  flag: boolean;
}

function context<T>(
  overrides: Partial<StrategyContext<T>> = {},
): StrategyContext<T> {
  return {
    symbol: 'AAPL',
    input: undefined as unknown as T,
    dataValidity: 'FRESH',
    atMs: T0,
    ...overrides,
  };
}

function alwaysSignal(kind = 'SYNTHETIC'): StrategySignal {
  return { kind };
}

function fakeInput(): SyntheticInput {
  return {
    bars: [{ close: 10, nested: { label: 'first' } }],
    flag: false,
  };
}

// ---------------------------------------------------------------------------
// A. Registration
// ---------------------------------------------------------------------------

describe('StrategyEngine registration', () => {
  it('A1 accepts a well-formed definition', () => {
    const engine = new StrategyEngine();
    const result = engine.register({ id: 'a', evaluate: () => null });
    expect(result).toEqual({ ok: true });
  });

  it('A2 rejects a duplicate id and keeps the original callback', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => ({ kind: 'FIRST' }) });
    const second = engine.register({ id: 'a', evaluate: () => ({ kind: 'SECOND' }) });

    expect(second).toEqual({ ok: false, reason: 'DUPLICATE_ID' });

    engine.activate('a', 'AAPL');
    const result = engine.evaluate('a', context());
    expect(result?.signal?.kind).toBe('FIRST');
  });

  it('A3 rejects ids that are not non-empty strings', () => {
    const engine = new StrategyEngine();
    expect(engine.register({ id: '', evaluate: () => null })).toEqual({
      ok: false,
      reason: 'INVALID_ID',
    });
    expect(engine.register({ id: '   ', evaluate: () => null })).toEqual({
      ok: false,
      reason: 'INVALID_ID',
    });
    expect(
      engine.register({ id: 7 as unknown as string, evaluate: () => null }),
    ).toEqual({ ok: false, reason: 'INVALID_ID' });
  });

  it('A4 rejects a definition whose callback is not a function', () => {
    const engine = new StrategyEngine();
    const bad = { id: 'a', evaluate: 'not a function' } as unknown as StrategyDefinition<unknown>;
    expect(engine.register(bad)).toEqual({ ok: false, reason: 'INVALID_CALLBACK' });
  });

  it('A5 registers strategies independently of each other', () => {
    const engine = new StrategyEngine();
    expect(engine.register({ id: 'a', evaluate: () => null }).ok).toBe(true);
    expect(engine.register({ id: 'b', evaluate: () => null }).ok).toBe(true);
    expect(engine.register({ id: 'c', evaluate: () => null }).ok).toBe(true);
    expect(engine.listActive()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// B. Activation
// ---------------------------------------------------------------------------

describe('StrategyEngine activation', () => {
  it('B1 activates a registered strategy for a symbol', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    expect(engine.activate('a', 'AAPL')).toBe(true);
    expect(engine.isActive('a', 'AAPL')).toBe(true);
  });

  it('B2 refuses activation for an unknown strategy', () => {
    const engine = new StrategyEngine();
    expect(engine.activate('nope', 'AAPL')).toBe(false);
    expect(engine.listActive()).toEqual([]);
  });

  it('B3 refuses activation for an invalid symbol and changes no state', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });

    expect(engine.activate('a', '')).toBe(false);
    expect(engine.activate('a', '   ')).toBe(false);
    expect(engine.activate('a', 'AA PL')).toBe(false);
    expect(engine.activate('a', 'AAPL!')).toBe(false);
    expect(engine.activate('a', null as unknown as string)).toBe(false);
    expect(engine.activate('a', 'X'.repeat(64))).toBe(false);

    expect(engine.listActive()).toEqual([]);
    expect(engine.isActive('a', 'AAPL')).toBe(false);
  });

  it('B4 activation is independent per strategy for the same symbol', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.register({ id: 'b', evaluate: () => null });

    engine.activate('a', 'AAPL');

    expect(engine.isActive('a', 'AAPL')).toBe(true);
    expect(engine.isActive('b', 'AAPL')).toBe(false);
    expect(engine.evaluate('b', context())).toBeUndefined();
  });

  it('B5 activation is independent per symbol for the same strategy', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });

    engine.activate('a', 'AAPL');

    expect(engine.isActive('a', 'AAPL')).toBe(true);
    expect(engine.isActive('a', 'MSFT')).toBe(false);
    expect(engine.evaluate('a', context({ symbol: 'MSFT' }))).toBeUndefined();
  });

  it('B6 deactivate reports whether the pair was active, and is idempotent-safe', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');

    expect(engine.deactivate('a', 'AAPL')).toBe(true);
    expect(engine.deactivate('a', 'AAPL')).toBe(false);
    expect(engine.isActive('a', 'AAPL')).toBe(false);
    expect(engine.evaluate('a', context())).toBeUndefined();
  });

  it('B7 deactivate for an unknown strategy or invalid symbol is a no-op', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');

    expect(engine.deactivate('unknown', 'AAPL')).toBe(false);
    expect(engine.deactivate('a', 'bad symbol')).toBe(false);
    expect(engine.isActive('a', 'AAPL')).toBe(true);
  });

  it('B8 listActive filters by symbol and preserves activation order', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'b', evaluate: () => null });
    engine.register({ id: 'a', evaluate: () => null });
    engine.register({ id: 'c', evaluate: () => null });

    engine.activate('b', 'AAPL');
    engine.activate('a', 'AAPL');
    engine.activate('c', 'MSFT');

    expect(engine.listActive()).toEqual(['b', 'a', 'c']);
    expect(engine.listActive('AAPL')).toEqual(['b', 'a']);
    expect(engine.listActive('MSFT')).toEqual(['c']);
    expect(engine.listActive('TSLA')).toEqual([]);
    expect(engine.listActive('bad symbol')).toEqual([]);
  });

  it('B9 symbols are normalised on activation and on evaluation', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });

    expect(engine.activate('a', '  aapl ')).toBe(true);
    expect(engine.isActive('a', 'AAPL')).toBe(true);
    expect(engine.isActive('a', 'aapl')).toBe(true);

    const result = engine.evaluate('a', context({ symbol: '  aapl  ' }));
    expect(result?.record.symbol).toBe('AAPL');
  });
});

// ---------------------------------------------------------------------------
// C. Fail-closed validity
// ---------------------------------------------------------------------------

describe('StrategyEngine fail-closed validation', () => {
  function spyEngine(): { engine: StrategyEngine; calls: () => number } {
    const engine = new StrategyEngine();
    let calls = 0;
    engine.register({
      id: 'a',
      evaluate: () => {
        calls += 1;
        return null;
      },
    });
    engine.activate('a', 'AAPL');
    return { engine, calls: () => calls };
  }

  it('C1 unknown dataValidity is refused and the strategy never runs', () => {
    const { engine, calls } = spyEngine();
    for (const value of ['fresh', 'Fresh', 'VALID', '', 0, 1, true, {}, ['FRESH']]) {
      const result = engine.evaluate(
        'a',
        context({ dataValidity: value as never }),
      );
      expect(result?.record.outcome).toBe('SKIPPED_INVALID');
      expect(result?.record.reason).toBe('UNKNOWN_DATA_VALIDITY');
      expect(result?.signal).toBeNull();
    }
    expect(calls()).toBe(0);
  });

  it('C2 missing dataValidity is refused', () => {
    const { engine, calls } = spyEngine();
    for (const value of [undefined, null]) {
      const result = engine.evaluate('a', context({ dataValidity: value as never }));
      expect(result?.record.outcome).toBe('SKIPPED_INVALID');
      expect(result?.record.reason).toBe('UNKNOWN_DATA_VALIDITY');
    }
    expect(calls()).toBe(0);
  });

  it('C3 non-finite and non-numeric timestamps are refused', () => {
    const { engine, calls } = spyEngine();
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -Infinity, '0', null, undefined]) {
      const result = engine.evaluate('a', context({ atMs: value as never }));
      expect(result?.record.outcome).toBe('SKIPPED_INVALID');
      expect(result?.record.reason).toBe('INVALID_TIMESTAMP');
      expect(result?.record.atMs).toBe(0);
    }
    expect(calls()).toBe(0);
  });

  it('C4 an unusable symbol is refused explicitly rather than silently skipped', () => {
    const { engine, calls } = spyEngine();
    for (const value of ['', '   ', 'AA PL', 'AAPL!', null, undefined, 42]) {
      const result = engine.evaluate('a', context({ symbol: value as never }));
      expect(result?.record.outcome).toBe('SKIPPED_INVALID');
      expect(result?.record.reason).toBe('INVALID_SYMBOL');
    }
    expect(calls()).toBe(0);
  });

  it('C5 a missing context is refused rather than throwing', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');

    for (const value of [undefined, null, 7, 'nope']) {
      const result = engine.evaluate('a', value as never);
      expect(result?.record.outcome).toBe('SKIPPED_INVALID');
      expect(result?.record.reason).toBe('INVALID_SYMBOL');
    }
  });

  it('C6 dataValidity INVALID maps to SKIPPED_INVALID', () => {
    const { engine, calls } = spyEngine();
    const result = engine.evaluate('a', context({ dataValidity: 'INVALID' }));
    expect(result?.record.outcome).toBe('SKIPPED_INVALID');
    expect(result?.record.reason).toBe('DATA_INVALID');
    expect(result?.signal).toBeNull();
    expect(calls()).toBe(0);
  });

  it('C7 dataValidity STALE maps to SKIPPED_STALE', () => {
    const { engine, calls } = spyEngine();
    const result = engine.evaluate('a', context({ dataValidity: 'STALE' }));
    expect(result?.record.outcome).toBe('SKIPPED_STALE');
    expect(result?.record.reason).toBe('DATA_STALE');
    expect(result?.signal).toBeNull();
    expect(calls()).toBe(0);
  });

  it('C8 a refused evaluation is still logged, with the injected atMs', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');

    engine.evaluate('a', context({ dataValidity: 'STALE', atMs: T0 + 5 }));
    engine.evaluate('a', context({ dataValidity: 'INVALID', atMs: T0 + 6 }));

    const log = engine.getLog().all();
    expect(log).toHaveLength(2);
    expect(log.map((entry) => entry.atMs)).toEqual([T0 + 5, T0 + 6]);
    expect(log.map((entry) => entry.outcome)).toEqual(['SKIPPED_STALE', 'SKIPPED_INVALID']);
  });
});

// ---------------------------------------------------------------------------
// D. Scope
// ---------------------------------------------------------------------------

describe('StrategyEngine scope', () => {
  it('D1 an inactive pair returns undefined and writes no record', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    // registered but never activated

    expect(engine.evaluate('a', context())).toBeUndefined();
    expect(engine.getLog().all()).toEqual([]);
  });

  it('D2 an unregistered strategy returns undefined and writes no record', () => {
    const engine = new StrategyEngine();
    expect(engine.evaluate('ghost', context())).toBeUndefined();
    expect(engine.getLog().all()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// E. Outcomes
// ---------------------------------------------------------------------------

describe('StrategyEngine outcomes', () => {
  function activeEngine(evaluate: (input: StrategyInput<unknown>) => unknown) {
    const engine = new StrategyEngine();
    engine.register({
      id: 'a',
      evaluate: evaluate as never,
    });
    engine.activate('a', 'AAPL');
    return engine;
  }

  it('E1 a returned signal produces a SIGNAL record and returns the signal', () => {
    const engine = activeEngine(() => ({ kind: 'SYNTHETIC_UP' }));
    const result = engine.evaluate('a', context());
    expect(result?.record.outcome).toBe('SIGNAL');
    expect(result?.record.reason).toBe('SIGNAL_RETURNED');
    expect(result?.signal).toEqual({ kind: 'SYNTHETIC_UP' });
  });

  it('E2 returning null produces NO_SIGNAL', () => {
    const engine = activeEngine(() => null);
    const result = engine.evaluate('a', context());
    expect(result?.record.outcome).toBe('NO_SIGNAL');
    expect(result?.signal).toBeNull();
  });

  it('E3 returning undefined is treated the same as null', () => {
    const engine = activeEngine(() => undefined);
    const result = engine.evaluate('a', context());
    expect(result?.record.outcome).toBe('NO_SIGNAL');
    expect(result?.signal).toBeNull();
  });

  it('E4 returning a non-signal value is an error, not a silent no-op', () => {
    for (const value of [42, 'nope', true, [], { noKind: true }]) {
      const engine = activeEngine(() => value);
      const result = engine.evaluate('a', context());
      expect(result?.record.outcome).toBe('SKIPPED_ERROR');
      expect(result?.record.reason).toBe('STRATEGY_THREW');
      expect(result?.signal).toBeNull();
    }
  });

  it('E5 a non-serialisable signal payload is returned by reference, never logged', () => {
    const cyclic: Record<string, unknown> = { name: 'cyclic' };
    cyclic.self = cyclic;

    class Custom {
      constructor(readonly value: number) {}
    }

    const payload = {
      cyclic,
      fn: (): string => 'called?',
      sym: Symbol('s'),
      instance: new Custom(3),
      map: new Map([['k', 1]]),
      set: new Set([1, 2]),
      when: new Date(T0),
    };

    let received: unknown;
    const engine = activeEngine(() => {
      received = payload;
      return { kind: 'SYNTHETIC', payload };
    });

    const result = engine.evaluate('a', context());
    expect(result?.record.outcome).toBe('SIGNAL');
    expect((result?.signal as { payload: unknown }).payload).toBe(payload);
    expect(received).toBe(payload);
    // The record itself stays flat and serialisable.
    expect(JSON.parse(JSON.stringify(result!.record))).toEqual(result!.record);
  });

  it('E6 the strategy receives the normalised symbol and its own id', () => {
    let seen: { symbol: string; strategyId: string } | undefined;
    const engine = activeEngine((input) => {
      seen = { symbol: input.symbol, strategyId: input.strategyId };
      return null;
    });
    engine.activate('a', 'MSFT');
    engine.evaluate('a', context({ symbol: ' msft ' }));
    expect(seen).toEqual({ symbol: 'MSFT', strategyId: 'a' });
  });
});

// ---------------------------------------------------------------------------
// F. Error containment
// ---------------------------------------------------------------------------

describe('StrategyEngine error containment', () => {
  it('F1 a throwing strategy produces SKIPPED_ERROR with the message', () => {
    const engine = new StrategyEngine();
    engine.register({
      id: 'boom',
      evaluate: () => {
        throw new Error('synthetic failure');
      },
    });
    engine.activate('boom', 'AAPL');

    const result = engine.evaluate('boom', context());
    expect(result?.record.outcome).toBe('SKIPPED_ERROR');
    expect(result?.record.reason).toBe('STRATEGY_THREW');
    expect(result?.record.detail).toBe('synthetic failure');
    expect(result?.signal).toBeNull();
  });

  it('F2 non-Error throws are contained too', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => { throw 'plain string'; } });
    engine.activate('a', 'AAPL');
    expect(engine.evaluate('a', context())?.record.outcome).toBe('SKIPPED_ERROR');

    const engine2 = new StrategyEngine();
    engine2.register({
      id: 'a',
      evaluate: () => {
        throw {
          toString(): string {
            throw new Error('nope');
          },
        };
      },
    });
    engine2.activate('a', 'AAPL');
    // `Object.prototype.toString` does not consult `toString`, so a hostile
    // `toString` cannot break error reporting.
    expect(engine2.evaluate('a', context())?.record.detail).toBe('[object Object]');

    const engine3 = new StrategyEngine();
    engine3.register({ id: 'a', evaluate: () => { throw Symbol('sym'); } });
    engine3.activate('a', 'AAPL');
    expect(engine3.evaluate('a', context())?.record.outcome).toBe('SKIPPED_ERROR');

    const engine4 = new StrategyEngine();
    engine4.register({
      id: 'a',
      evaluate: () => {
        throw new Error(''); // empty message falls back to the error name
      },
    });
    engine4.activate('a', 'AAPL');
    expect(engine4.evaluate('a', context())?.record.detail).toBe('Error');
  });

  it('F3 one failing pair does not affect any other pair', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'boom', evaluate: () => { throw new Error('x'); } });
    engine.register({ id: 'fine', evaluate: () => alwaysSignal('OK') });
    engine.activate('boom', 'AAPL');
    engine.activate('fine', 'AAPL');
    engine.activate('fine', 'MSFT');

    expect(engine.evaluate('boom', context({ symbol: 'AAPL' }))?.record.outcome).toBe('SKIPPED_ERROR');
    expect(engine.evaluate('fine', context({ symbol: 'AAPL' }))?.record.outcome).toBe('SIGNAL');
    expect(engine.evaluate('fine', context({ symbol: 'MSFT' }))?.record.outcome).toBe('SIGNAL');

    expect(engine.getLog().outcomes()).toEqual(['SKIPPED_ERROR', 'SIGNAL']);
  });

  it('F4 persistent failures are logged every time; no retry or suspension exists', () => {
    const engine = new StrategyEngine();
    let attempts = 0;
    engine.register({
      id: 'flaky',
      evaluate: () => {
        attempts += 1;
        throw new Error('always');
      },
    });
    engine.activate('flaky', 'AAPL');

    for (let i = 0; i < 5; i += 1) {
      expect(engine.evaluate('flaky', context())?.record.outcome).toBe('SKIPPED_ERROR');
    }

    expect(attempts).toBe(5);
    expect(engine.isActive('flaky', 'AAPL')).toBe(true);
    expect(engine.getLog().size).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// G. Input isolation
// ---------------------------------------------------------------------------

describe('StrategyEngine input isolation', () => {
  it('G1 the input graph is deep-frozen before the strategy runs', () => {
    let observed: SyntheticInput | undefined;
    const engine = new StrategyEngine();
    engine.register({
      id: 'a',
      evaluate: (input) => {
        observed = input.context.input as SyntheticInput;
        return null;
      },
    });
    engine.activate('a', 'AAPL');

    const input = fakeInput();
    engine.evaluate('a', context({ input }));

    expect(observed).toBe(input);
    expect(Object.isFrozen(input)).toBe(true);
    expect(Object.isFrozen(input.bars)).toBe(true);
    expect(Object.isFrozen(input.bars[0])).toBe(true);
    expect(Object.isFrozen(input.bars[0].nested)).toBe(true);
  });

  it('G2 an accidental write to nested input throws and is recorded as SKIPPED_ERROR', () => {
    const engine = new StrategyEngine();
    engine.register({
      id: 'mutator',
      evaluate: (input) => {
        (input.context.input as SyntheticInput).bars[0].nested.label = 'mutated';
        return null;
      },
    });
    engine.activate('mutator', 'AAPL');

    const input = fakeInput();
    const result = engine.evaluate('mutator', context({ input }));

    expect(result?.record.outcome).toBe('SKIPPED_ERROR');
    expect(result?.record.reason).toBe('STRATEGY_THREW');
    expect(input.bars[0].nested.label).toBe('first');
  });

  it('G3 one strategy cannot corrupt the input another strategy will observe', () => {
    const shared = fakeInput();
    const engine = new StrategyEngine();

    engine.register({
      id: 'vandal',
      evaluate: (input) => {
        (input.context.input as SyntheticInput).flag = true;
        return null;
      },
    });
    engine.register({
      id: 'observer',
      evaluate: (input) => ({ kind: 'OBSERVED', payload: (input.context.input as SyntheticInput).flag }),
    });
    engine.activate('vandal', 'AAPL');
    engine.activate('observer', 'AAPL');

    const vandal = engine.evaluate('vandal', context({ input: shared }));
    const observer = engine.evaluate('observer', context({ input: shared }));

    expect(vandal?.record.outcome).toBe('SKIPPED_ERROR');
    expect(observer?.record.outcome).toBe('SIGNAL');
    expect(observer?.signal?.payload).toBe(false);
    expect(shared.flag).toBe(false);
  });

  it('G4 a strategy cannot write to input a *previous* strategy already read', () => {
    const shared = fakeInput();
    let firstSeen: SyntheticInput | undefined;
    const engine = new StrategyEngine();
    engine.register({
      id: 'first',
      evaluate: (input) => {
        firstSeen = input.context.input as SyntheticInput;
        return null;
      },
    });
    engine.register({
      id: 'second',
      evaluate: (input) => {
        (input.context.input as SyntheticInput).bars.push({ close: 99, nested: { label: 'injected' } });
        return null;
      },
    });
    engine.activate('first', 'AAPL');
    engine.activate('second', 'AAPL');

    engine.evaluate('first', context({ input: shared }));
    engine.evaluate('second', context({ input: shared }));

    expect(firstSeen?.bars).toHaveLength(1);
    expect(shared.bars).toHaveLength(1);
  });

  it('G5 the strategy input wrapper is frozen, so the symbol cannot be reassigned', () => {
    const engine = new StrategyEngine();
    let wrapperFrozen = false;
    let sawSwap = false;
    engine.register({
      id: 'a',
      evaluate: (input) => {
        wrapperFrozen = Object.isFrozen(input);
        try {
          (input as { symbol: string }).symbol = 'MSFT';
          sawSwap = true;
        } catch {
          sawSwap = false;
        }
        return null;
      },
    });
    engine.activate('a', 'AAPL');

    const result = engine.evaluate('a', context());
    expect(wrapperFrozen).toBe(true);
    expect(sawSwap).toBe(false);
    expect(result?.record.symbol).toBe('AAPL');
  });

  it('G6 cyclic input does not hang or throw during preparation', () => {
    const input: Record<string, unknown> = { label: 'cyclic' };
    input.self = input;
    const array: unknown[] = [input];
    array.push(array);
    input.array = array;

    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');

    const result = engine.evaluate('a', context({ input }));
    expect(result?.record.outcome).toBe('NO_SIGNAL');
    expect(Object.isFrozen(input)).toBe(true);
  });

  it('G7 functions and accessors in the input graph are not invoked by preparation', () => {
    let getterCalls = 0;
    let functionCalls = 0;
    const input = {
      lazy: {
        get expensive(): number {
          getterCalls += 1;
          return 1;
        },
      },
      run: (): number => {
        functionCalls += 1;
        return 1;
      },
    };

    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');

    engine.evaluate('a', context({ input }));
    expect(getterCalls).toBe(0);
    expect(functionCalls).toBe(0);
    expect(Object.isFrozen(input.run)).toBe(true);
  });

  it('G8 the engine retains no reference to the input after the call', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');

    const input = fakeInput();
    engine.evaluate('a', context({ input }));

    // The log is the engine's only durable state, and it is flat primitives.
    for (const entry of engine.getLog().all()) {
      expect(entry).not.toHaveProperty('input');
      expect(JSON.stringify(entry)).toBe(JSON.stringify({ ...entry }));
    }
    expect(Object.values(engine as unknown as Record<string, unknown>).some((value) =>
      Array.isArray(value) ? value.includes(input) : value === input,
    )).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// H. Determinism and telemetry separation
// ---------------------------------------------------------------------------

describe('StrategyEngine determinism', () => {
  function scriptedEngine(): StrategyEngine {
    const engine = new StrategyEngine();
    engine.register({ id: 'up', evaluate: () => ({ kind: 'UP' }) });
    engine.register({ id: 'down', evaluate: () => null });
    engine.register({ id: 'boom', evaluate: () => { throw new Error('boom'); } });
    engine.activate('up', 'AAPL');
    engine.activate('up', 'MSFT');
    engine.activate('down', 'AAPL');
    engine.activate('down', 'MSFT');
    engine.activate('boom', 'AAPL');
    return engine;
  }

  function runScript(engine: StrategyEngine): void {
    engine.evaluate('up', context({ symbol: 'AAPL', atMs: T0 }));
    engine.evaluate('down', context({ symbol: 'MSFT', atMs: T0 + 1 }));
    engine.evaluate('up', context({ symbol: 'MSFT', atMs: T0 + 2 }));
    engine.evaluate('up', context({ symbol: 'AAPL', dataValidity: 'STALE', atMs: T0 + 3 }));
    engine.evaluate('down', context({ symbol: 'AAPL', dataValidity: 'INVALID', atMs: T0 + 4 }));
    engine.evaluate('boom', context({ symbol: 'AAPL', atMs: T0 + 5 }));
    engine.evaluate('up', context({ symbol: 'AAPL', dataValidity: 'nonsense' as never, atMs: T0 + 6 }));
    engine.evaluate('up', context({ symbol: 'AAPL', atMs: Number.NaN }));
  }

  it('H1 identical call sequences produce byte-identical records', () => {
    const first = scriptedEngine();
    const second = scriptedEngine();
    runScript(first);
    runScript(second);

    expect(JSON.stringify(first.getLog().all())).toBe(JSON.stringify(second.getLog().all()));
    expect(first.getLog().all()).toHaveLength(8);
  });

  it('H2 sequence numbers are monotonic and dense from 1', () => {
    const engine = scriptedEngine();
    runScript(engine);
    const sequences = engine.getLog().all().map((entry) => entry.sequence);
    expect(sequences).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('H3 records contain only injected time and stable reason codes', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');
    engine.evaluate('a', context({ atMs: T0 }));

    expect(engine.getLog().all()[0]).toEqual({
      sequence: 1,
      strategyId: 'a',
      symbol: 'AAPL',
      atMs: T0,
      outcome: 'NO_SIGNAL',
      reason: 'NULL_SIGNAL_RETURNED',
    });
  });

  it('H4 records never carry timing, and telemetry is returned separately', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'slow', evaluate: () => {
      let total = 0;
      for (let i = 0; i < 20000; i += 1) total += i;
      return { kind: 'SLOW', payload: total };
    } });
    engine.activate('slow', 'AAPL');

    const result = engine.evaluate('slow', context({ atMs: T0 })) as EvaluationResult;
    const [record] = engine.getLog().all();

    expect(Object.keys(record).sort()).toEqual([
      'atMs',
      'outcome',
      'reason',
      'sequence',
      'strategyId',
      'symbol',
    ]);
    expect(record).not.toHaveProperty('durationMs');
    expect(record).not.toHaveProperty('telemetry');
    expect(typeof result.telemetry.durationMs).toBe('number');
    expect(result.telemetry.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('H5 telemetry varies with the callback but records do not', () => {
    const build = (delaySpin: number) => {
      const engine = new StrategyEngine();
      engine.register({ id: 'a', evaluate: () => {
        let total = 0;
        for (let i = 0; i < delaySpin; i += 1) total += i;
        return null;
      } });
      engine.activate('a', 'AAPL');
      return engine.evaluate('a', context({ atMs: T0 }))!;
    };

    const slow = build(400000);
    const fast = build(10);

    expect(JSON.stringify(slow.record)).toBe(JSON.stringify(fast.record));
  });

  it('H6 engines are fully independent', () => {
    const first = scriptedEngine();
    const second = scriptedEngine();
    runScript(first);

    expect(second.getLog().size).toBe(0);
    expect(first.getLog().all()).not.toEqual(second.getLog().all());
  });

  it('H7 engine instances do not share sequence counters or log state', () => {
    const first = new StrategyEngine();
    first.register({ id: 'a', evaluate: () => null });
    first.activate('a', 'AAPL');

    const second = new StrategyEngine();
    second.register({ id: 'a', evaluate: () => null });
    second.activate('a', 'AAPL');

    first.evaluate('a', context({ atMs: T0 }));
    second.evaluate('a', context({ atMs: T0 + 100 }));
    first.evaluate('a', context({ atMs: T0 + 200 }));

    expect(first.getLog().all().map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(first.getLog().all().map((entry) => entry.atMs)).toEqual([T0, T0 + 200]);
    expect(second.getLog().all().map((entry) => entry.sequence)).toEqual([1]);
    expect(second.getLog().all().map((entry) => entry.atMs)).toEqual([T0 + 100]);
  });

  it('H8 an async strategy callback is treated as an invalid return, not awaited', () => {
    const engine = new StrategyEngine();
    engine.register({
      id: 'async',
      evaluate: () => Promise.resolve({ kind: 'LATER' }) as unknown as never,
    });
    engine.activate('async', 'AAPL');

    const result = engine.evaluate('async', context());
    expect(result?.record.outcome).toBe('SKIPPED_ERROR');
    expect(result?.signal).toBeNull();
  });
});