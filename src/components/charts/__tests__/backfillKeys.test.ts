/**
 * Paper Party — Ctrl+B BACKFILL SHORTCUT: decision + CONFLICT AUDIT.
 *
 * Requirement (checked before, not after, assigning the binding): Ctrl+B must not silently
 * override anything. This file proves that three ways:
 *
 *  1. FUNCTIONALLY — the same input is fed to every other key decision that could plausibly
 *     claim it (`chartNavAction`, `symbolEntryKeyAction`) and each one refuses it, while
 *     still claiming their OWN key. No handler can shadow another.
 *  2. BY SOURCE SCAN — every non-test source file that mentions BOTH `ctrlKey` and a literal
 *     `b` key is enumerated, so a NEW Ctrl+B handler added later fails this test instead of
 *     quietly co-existing with this one. The expected set is fixed and explained.
 *  3. BY WIRING — `DizerWorkspace` decides Ctrl+B BEFORE chart navigation and returns
 *     immediately, so a claimed event is handled exactly once.
 *
 * The refusals themselves (editable target, Alt/Meta/Shift, consumed event) are in
 * `backfillKeys.test.ts`'s first describe block.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backfillKeyAction, type BackfillKeyInput } from '../backfillKeys';
import { chartNavAction } from '../chartNavigation';
import { symbolEntryKeyAction } from '../symbolEntryKeys';

const ROOT = process.cwd();

function key(overrides: Partial<BackfillKeyInput> = {}): BackfillKeyInput {
  return {
    key: 'b',
    ctrlKey: true,
    shiftKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    editableTarget: false,
    ...overrides,
  };
}

/** Every non-test `.ts`/`.tsx` file under `src`, as repo-relative POSIX-ish paths. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__') continue;
      sourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('Ctrl+B key decision', () => {
  it('claims exactly Ctrl+B, in either case', () => {
    expect(backfillKeyAction(key())).toBe('requestBackfill');
    expect(backfillKeyAction(key({ key: 'B' }))).toBe('requestBackfill');
  });

  it('is REFUSED while typing in an editable field (never hijacks text input)', () => {
    expect(backfillKeyAction(key({ editableTarget: true }))).toBeNull();
  });

  it('is refused when a higher-priority handler already consumed the event', () => {
    expect(backfillKeyAction(key({ defaultPrevented: true }))).toBeNull();
  });

  it('is refused for Alt / Meta / Shift, and without Ctrl', () => {
    expect(backfillKeyAction(key({ altKey: true }))).toBeNull();
    expect(backfillKeyAction(key({ metaKey: true }))).toBeNull();
    expect(backfillKeyAction(key({ shiftKey: true }))).toBeNull();
    expect(backfillKeyAction(key({ ctrlKey: false }))).toBeNull();
  });

  it('claims no key other than b', () => {
    for (const k of ['k', 'f', 's', 'd', '+', '-', '0', 'ArrowLeft', 'Enter', 'Escape']) {
      expect(backfillKeyAction(key({ key: k }))).toBeNull();
    }
  });
});

describe('Ctrl+B conflict audit', () => {
  it('chart navigation does not claim Ctrl+B (and still claims its own zoom keys)', () => {
    expect(
      chartNavAction({
        key: 'b',
        ctrlKey: true,
        shiftKey: false,
        metaKey: false,
        altKey: false,
        defaultPrevented: false,
        editableTarget: false,
      })
    ).toBeNull();
    expect(
      chartNavAction({
        key: '+',
        ctrlKey: true,
        shiftKey: false,
        metaKey: false,
        altKey: false,
        defaultPrevented: false,
        editableTarget: false,
      })
    ).toBe('zoomIn');
  });

  it('ticker entry does not claim Ctrl+B — and keeps Ctrl+K, which this shortcut refuses', () => {
    const entry = (k: string) =>
      symbolEntryKeyAction({
        key: k,
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        active: false,
        current: '',
        editableTarget: false,
      });

    // Ctrl+B reaches US, and the ticker entry ignores it (any other Ctrl combo is ignored).
    expect(entry('b')).toEqual({ type: 'ignore' });
    expect(backfillKeyAction(key({ key: 'k' }))).toBeNull();

    // ...while Ctrl+K still opens ticker entry and we never take it away from it.
    expect(entry('k')).toEqual({ type: 'open', initial: '', viaShortcut: true });

    // A bare `b` still STARTS a ticker entry: the shortcut must never have taken letters.
    expect(
      symbolEntryKeyAction({
        key: 'b',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        active: false,
        current: '',
        editableTarget: false,
      })
    ).toEqual({ type: 'open', initial: 'B', viaShortcut: false });
  });

  it('the paper Alt+B hotkey stays out of reach of this shortcut (and vice versa)', () => {
    // We refuse Alt entirely...
    expect(backfillKeyAction(key({ altKey: true }))).toBeNull();
    // ...and the paper handler refuses ANY event carrying Ctrl, so Ctrl+B can never reach it.
    const terminal = readFileSync(join(ROOT, 'src', 'components', 'Terminal.tsx'), 'utf8');
    expect(terminal).toContain('if (!event.altKey || event.ctrlKey || event.metaKey) return;');
    expect(terminal).toContain("case 'b': // Alt+B = evaluate the BUY side");
  });

  it('no other source file claims a Ctrl+B binding', () => {
    const hits = sourceFiles(join(ROOT, 'src'))
      .map((full) => relative(ROOT, full).split(sep).join('/'))
      .filter((rel) => {
        const src = readFileSync(join(ROOT, rel), 'utf8');
        return /\bctrlKey\b/.test(src) && /['"`]b['"`]/.test(src);
      })
      .sort();

    // The only two files in the codebase that mention BOTH are:
    //  - backfillKeys.ts   this binding (BACKFILL_KEY = 'b');
    //  - Terminal.tsx      the Alt+B paper hotkey, which is Alt-gated AND Ctrl-refusing
    //                       (both asserted above, so it cannot also be a Ctrl+B handler).
    // A third file appearing here means somebody added a Ctrl+B handler — that is a
    // CONFLICT and must be reconciled deliberately, never left to overlap silently.
    expect(hits).toEqual([
      'src/components/Terminal.tsx',
      'src/components/charts/backfillKeys.ts',
    ]);
    // Explicit budget: this scan reads every non-test source file, so its disk I/O competes
    // with ~135 parallel workers on a cold transform cache. The assertion is unchanged.
  }, 60_000);
});

describe('DizerWorkspace Ctrl+B wiring', () => {
  const workspace = readFileSync(
    join(ROOT, 'src', 'components', 'workspace', 'DizerWorkspace.tsx'),
    'utf8'
  );

  it('decides the backfill BEFORE chart navigation, and returns after handling it', () => {
    const backfillAt = workspace.indexOf('backfillKeyAction({');
    const navAt = workspace.indexOf('chartNavAction({');
    expect(backfillAt).toBeGreaterThan(-1);
    expect(navAt).toBeGreaterThan(backfillAt);

    // The claimed branch must consume the event and bail out, so nothing downstream runs.
    const branch = workspace.slice(backfillAt, navAt);
    expect(branch).toContain('e.preventDefault()');
    expect(branch).toContain('requestBackfillRef.current()');
    expect(branch).toMatch(/return;/);
  });

  it('shares ONE editable-target decision with chart navigation (typing wins everywhere)', () => {
    const first = workspace.indexOf('const editableTarget = isEditableTarget(e.target);');
    expect(first).toBeGreaterThan(-1);
    const backfillAt = workspace.indexOf('backfillKeyAction({');
    const navAt = workspace.indexOf('chartNavAction({');
    expect(first).toBeLessThan(backfillAt);
    // Both decisions consume the pre-computed value rather than recomputing it.
    expect(workspace.slice(backfillAt, navAt)).toContain('editableTarget,');
    expect(workspace.slice(navAt, navAt + 400)).toContain('editableTarget,');
  });

  it('renders the feedback line with all four required states reachable', () => {
    const hook = readFileSync(join(ROOT, 'src', 'hooks', 'useHistoricalBackfill.ts'), 'utf8');
    expect(hook).toContain("'requested'");
    expect(hook).toContain("'loading'");
    expect(hook).toContain("'completed'");
    expect(hook).toContain("'failed'");
    // The status line itself is a polite live region, not a dialog: a retry must never
    // disturb the charts, their panes, or a drag in progress.
    expect(workspace).toContain('role="status"');
    expect(workspace).toContain('aria-live="polite"');
  });
});
