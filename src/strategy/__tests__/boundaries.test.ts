import { describe, expect, it } from 'vitest';
import { DecisionLog } from '../DecisionLog';
import { StrategyEngine } from '../StrategyEngine';
import type { DecisionRecord } from '../types';

/**
 * Static import-boundary checks.
 *
 * S1's central claim is that the strategy decision core cannot place an order:
 * it has no broker, no execution engine, no React and no market-data feed. A
 * claim like that is only worth something if it is mechanically enforced, so it
 * is enforced here by reading raw source text rather than by trusting a
 * convention.
 *
 * The module pattern is deliberately non-recursive (`../*.ts`): the audit covers
 * the four shipped source modules only, not the test files, which import
 * `vitest` by design.
 */
const MODULE_SOURCES = import.meta.glob('../*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const MODULE_NAMES = ['../types.ts', '../DecisionLog.ts', '../StrategyEngine.ts', '../index.ts'];

/** Directory of this test file, as path segments, for resolving specifiers. */
const IMPORTER_DIR = ['src', 'strategy', '__tests__'];

/** Capability vocabulary that must never appear in shipped module code. */
const FORBIDDEN_TOKENS = [
  'invoke',
  '@tauri-apps',
  'src-tauri',
  'engine/',
  'MarketDataSubscriptionManager',
  'TickerUniverseStore',
  'IndicatorStore',
  'react',
  'WebSocket',
  'fetch(',
  'XMLHttpRequest',
  'node:fs',
  'localStorage',
  'setInterval',
  'setTimeout',
];

/** Order-execution vocabulary that must never appear in shipped module code. */
const ORDER_TOKENS = [
  'broker',
  'order',
  'execute',
  'buy',
  'sell',
  'submit',
  'position',
  'portfolio',
  'route',
  'exchange',
  'venue',
];

/** Blank out block and line comments so that prose cannot trip the token scans. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1 ');
}

/** Every module specifier referenced by a source file. */
function specifiers(source: string): string[] {
  const code = stripComments(source);
  const found: string[] = [];
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      found.push(match[1]);
    }
  }
  return found;
}

/** Resolve a relative specifier against a directory, as path segments. */
function resolveSpecifier(fromDir: string[], specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const parts = fromDir.slice();
  for (const segment of specifier.replace(/\\/g, '/').split('/')) {
    if (segment === '.' || segment.length === 0) continue;
    if (segment === '..') {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join('/');
}

/** Resolve an `import.meta.glob` key against this file's directory. */
function resolveKey(key: string): string {
  const resolved = resolveSpecifier(IMPORTER_DIR, key);
  return resolved ?? key.replace(/\\/g, '/');
}

describe('src/strategy import boundaries', () => {
  it('B1 the boundary audit actually found every module source', () => {
    const names = Object.keys(MODULE_SOURCES);
    for (const expected of MODULE_NAMES) {
      expect(names).toContain(expected);
    }
    expect(names.length).toBe(MODULE_NAMES.length);
  });

  it('B2 every shipped module has zero dependencies outside src/strategy', () => {
    for (const [path, source] of Object.entries(MODULE_SOURCES)) {
      for (const specifier of specifiers(source)) {
        const isInternal = specifier.startsWith('./') || specifier.startsWith('../');
        expect({ path, specifier, isInternal }, `${path} imports "${specifier}"`).toEqual({
          path,
          specifier,
          isInternal: true,
        });
      }
    }
  });

  it('B3 no module references a broker, Tauri, React, transport or market-data facility', () => {
    for (const [path, source] of Object.entries(MODULE_SOURCES)) {
      const code = stripComments(source);
      for (const token of FORBIDDEN_TOKENS) {
        expect(code.includes(token), `${path} references "${token}"`).toBe(false);
      }
    }
  });

  it('B4 no shipped module contains order-execution vocabulary', () => {
    for (const path of MODULE_NAMES) {
      const code = stripComments(MODULE_SOURCES[path]);
      for (const token of ORDER_TOKENS) {
        expect(code.includes(token), `${path} references "${token}"`).toBe(false);
      }
    }
  });

  it('B5 the engine surface contains no execution-capable method', () => {
    const methods = Object.getOwnPropertyNames(StrategyEngine.prototype)
      .filter((name) => name !== 'constructor')
      .sort();

    // `record` is TypeScript-private; TypeScript privacy is compile-time only,
    // so it is listed here because it genuinely exists at runtime.
    expect(methods).toEqual([
      'activate',
      'deactivate',
      'evaluate',
      'getLog',
      'isActive',
      'listActive',
      'record',
      'register',
    ]);

    for (const method of methods) {
      expect(/order|broker|execute|buy|sell|submit|route|place|fill|trade/i.test(method)).toBe(
        false,
      );
    }
  });

  it('B6 the log surface is append plus read-only inspection', () => {
    const methods = Object.getOwnPropertyNames(DecisionLog.prototype)
      .filter((name) => name !== 'constructor')
      .sort();
    // `limit` and `size` are getters, hence prototype members.
    expect(methods).toEqual(['all', 'append', 'clear', 'filterBy', 'limit', 'outcomes', 'size']);
  });

  it('B7 nothing outside src/strategy imports it', () => {
    const tree = import.meta.glob('../../**/*.ts', {
      query: '?raw',
      import: 'default',
      eager: true,
    }) as Record<string, string>;

    const scanned = Object.keys(tree).filter((key) => resolveKey(key).startsWith('src/'));
    expect(scanned.length).toBeGreaterThan(10);

    const offenders: string[] = [];
    for (const key of scanned) {
      const path = resolveKey(key);
      if (path.startsWith('src/strategy/')) continue;

      const dir = path.split('/').slice(0, -1);
      for (const specifier of specifiers(tree[key])) {
        const target = resolveSpecifier(dir, specifier);
        if (target !== null && target.startsWith('src/strategy')) {
          offenders.push(`${path} -> ${specifier}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it('B8 the engine holds no reference to any execution or transport object', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => null });
    engine.activate('a', 'AAPL');
    engine.evaluate('a', {
      symbol: 'AAPL',
      input: undefined,
      dataValidity: 'FRESH',
      atMs: 1_700_000_000_000,
    });

    const own = Object.getOwnPropertyNames(engine).sort();
    expect(own).toEqual(['active', 'log', 'nextSequence', 'strategies']);

    for (const key of own) {
      const value = (engine as unknown as Record<string, unknown>)[key];
      expect(['object', 'number']).toContain(typeof value);
    }
  });

  it('B9 decision records are flat plain data with no hidden payload', () => {
    const engine = new StrategyEngine();
    engine.register({ id: 'a', evaluate: () => ({ kind: 'X', payload: { nested: true } }) });
    engine.activate('a', 'AAPL');
    engine.evaluate('a', {
      symbol: 'AAPL',
      input: undefined,
      dataValidity: 'FRESH',
      atMs: 1_700_000_000_000,
    });

    const [entry] = engine.getLog().all();
    for (const value of Object.values(entry as unknown as Record<string, unknown>)) {
      expect(['string', 'number', 'boolean']).toContain(typeof value);
    }
    expect(Object.getPrototypeOf(entry as DecisionRecord)).toBe(Object.prototype);
    expect(entry).not.toHaveProperty('payload');
  });
});