/**
 * Paper Party — LIVE-ORDER BOUNDARY, ENFORCED BY A SOURCE SCAN.
 *
 * WHY THIS FILE EXISTS
 *
 * `paperOnlyBoundary.test.ts` opens by claiming to "prove that NO live brokerage order
 * submission is possible through any code path", but four of its assertions are
 * `expect(true).toBe(true)` placeholders annotated "actual verification is in code review".
 * A safety claim that is not executed is not evidence: it goes green no matter what the
 * source says.
 *
 * So the claim is re-stated here as a scan over the real source tree, using the same
 * whole-`src` source-scan technique `backfillKeys.test.ts` already uses. If an order path
 * ever reaches a component, hook or the paper engine, these tests fail.
 *
 * What is asserted:
 *   1. `submitOrder(` appears ONLY in `src/broker/**` (the adapter contract) and
 *      `src/engine/**` (currently unreferenced scaffolding).
 *   2. No component, hook, panel or paper file names any broker order verb at all.
 *   3. `TradeZeroBrokerAdapter` is imported by exactly one non-broker file (Terminal.tsx)
 *      and that file never submits an order.
 *   4. `src/paper/**` imports no broker module — the paper engine cannot reach a broker
 *      even by type.
 *
 * These are deliberately mechanical: they check the SOURCE, not a re-implementation.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** <repo>/src */
const SRC = join(__dirname, '..', '..');
/** <repo> */
const ROOT = join(__dirname, '..', '..', '..');

/** Only source the app can actually ship: TypeScript under src/, tests excluded. */
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (/\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const isTestFile = (p: string): boolean =>
  p.includes(`${sep}__tests__${sep}`) || /\.(test|spec)\.tsx?$/.test(p);

const rel = (p: string): string => relative(ROOT, p).split(sep).join('/');

/** Production (non-test) source, memoised because the walk is synchronous. */
let cached: string[] | null = null;
function productionFiles(): string[] {
  if (cached === null) cached = walk(SRC).filter((p) => !isTestFile(p));
  return cached;
}

const BROKER = 'src/broker/';
const ENGINE = 'src/engine/';

/** Paths that legitimately contain order verbs: the adapter contract and the engine scaffold. */
const allowed = (p: string): boolean => p.startsWith(BROKER) || p.startsWith(ENGINE);

const ORDER_VERBS = /\b(?:submitOrder|placeOrder|sendOrder|executeOrder)\s*\(/;

describe('live-order boundary (source scan)', () => {
  it(
    'only broker/engine files contain an order-submission verb',
    () => {
      const offenders = productionFiles()
        .filter((p) => ORDER_VERBS.test(readFileSync(p, 'utf8')))
        .map(rel)
        .filter((p) => !allowed(p));
      expect(offenders).toEqual([]);
    },
    60_000
  );

  it(
    'no UI, hook or paper file names any broker order verb',
    () => {
      const offenders = productionFiles()
        .filter((p) => rel(p).startsWith('src/paper/') || /src\/components\/|src\/hooks\//.test(rel(p)))
        .filter((p) => ORDER_VERBS.test(readFileSync(p, 'utf8')))
        .map(rel);
      expect(offenders).toEqual([]);
    },
    60_000
  );

  it(
    'TradeZeroBrokerAdapter is imported only by Terminal.tsx, which never submits orders',
    () => {
      const importers = productionFiles()
        .filter((p) => readFileSync(p, 'utf8').includes('TradeZeroBrokerAdapter'))
        .map(rel)
        .filter((p) => !p.startsWith(BROKER));
      // Exactly one non-broker reference: Terminal.tsx (read-only M2 connect() lifecycle).
      expect(importers).toEqual(['src/components/Terminal.tsx']);

      const terminal = readFileSync(join(ROOT, 'src', 'components', 'Terminal.tsx'), 'utf8');
      expect(ORDER_VERBS.test(terminal)).toBe(false);
      // The only lifecycle call it makes is connect().
      expect(/adapterRef\.current!\s*\)?\s*;\s*\n\s*void adapter\.connect\(\)/.test(terminal)).toBe(true);
    },
    60_000
  );

  it(
    'the paper engine imports no broker module',
    () => {
      const offenders = productionFiles()
        .filter((p) => rel(p).startsWith('src/paper/'))
        .filter((p) => /from\s+'[^']*broker/.test(readFileSync(p, 'utf8')))
        .map(rel);
      expect(offenders).toEqual([]);
    },
    60_000
  );
});
