/// <reference types="node" />
/**
 * REGRESSION COVER — real window fullscreen (F11 toggle, Escape exit).
 *
 * The decision is pure so it can be pinned without a Tauri runtime. The important
 * interaction is the one with the ticker overlay: Escape cancels the overlay and calls
 * `preventDefault`, so the fullscreen handler must see `defaultPrevented` and NOT also
 * leave fullscreen. Likewise an editable field owns F11/Escape.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  fullscreenApplyOutcome,
  fullscreenKeyAction,
  fullscreenStateFromWindow,
  type FullscreenKeyInput,
} from '../fullscreen';

const key = (over: Partial<FullscreenKeyInput>): FullscreenKeyInput => ({
  key: '',
  isFullscreen: false,
  defaultPrevented: false,
  editableTarget: false,
  ...over,
});

describe('fullscreen key decision', () => {
  it('F11 toggles whether or not we are already fullscreen', () => {
    expect(fullscreenKeyAction(key({ key: 'F11', isFullscreen: false }))).toBe('toggle');
    expect(fullscreenKeyAction(key({ key: 'F11', isFullscreen: true }))).toBe('toggle');
  });

  it('Escape exits only when fullscreen', () => {
    expect(fullscreenKeyAction(key({ key: 'Escape', isFullscreen: true }))).toBe('exit');
    expect(fullscreenKeyAction(key({ key: 'Escape', isFullscreen: false }))).toBe('ignore');
  });

  it('does NOT exit on an Escape another handler already consumed (the ticker overlay)', () => {
    expect(fullscreenKeyAction(key({ key: 'Escape', isFullscreen: true, defaultPrevented: true }))).toBe('ignore');
  });

  it('leaves F11 and Escape alone when focus is in a text field', () => {
    expect(fullscreenKeyAction(key({ key: 'F11', editableTarget: true }))).toBe('ignore');
    expect(fullscreenKeyAction(key({ key: 'Escape', isFullscreen: true, editableTarget: true }))).toBe('ignore');
  });

  it('ignores every other key', () => {
    for (const k of ['a', 'Enter', 'Tab', 'F10', 'F12', ' ']) {
      expect(fullscreenKeyAction(key({ key: k, isFullscreen: true }))).toBe('ignore');
    }
  });
});

/**
 * The 0.1.3 native failure was an ACL denial: `setFullscreen` needs
 * `core:window:allow-set-fullscreen`, which `core:window:default` does NOT grant. This
 * pins the permission so the capability cannot silently regress again.
 */
describe('fullscreen capability', () => {
  const capabilities = readFileSync(
    join(process.cwd(), 'src-tauri', 'capabilities', 'default.json'),
    'utf8'
  );

  it('grants core:window:allow-set-fullscreen', () => {
    expect(capabilities).toContain('core:window:allow-set-fullscreen');
  });

  it('still grants the base core + opener sets', () => {
    expect(capabilities).toContain('core:default');
    expect(capabilities).toContain('opener:default');
  });
});

describe('fullscreen apply outcome (API success / rejection)', () => {
  it('a successful call confirms the requested state', () => {
    expect(fullscreenApplyOutcome(true, null)).toEqual({ next: true, error: null });
    expect(fullscreenApplyOutcome(false, null)).toEqual({ next: false, error: null });
  });

  it('a rejected call keeps the current state and reports the error', () => {
    expect(fullscreenApplyOutcome(true, new Error('denied'))).toEqual({ next: null, error: 'denied' });
    expect(fullscreenApplyOutcome(true, 'boom')).toEqual({ next: null, error: 'boom' });
  });

  it('never flips to a false fullscreen indicator on rejection', () => {
    expect(fullscreenApplyOutcome(true, new Error('x')).next).toBeNull();
  });
});

describe('fullscreen state synchronization', () => {
  it('adopts a boolean reported by the window', () => {
    expect(fullscreenStateFromWindow(true)).toBe(true);
    expect(fullscreenStateFromWindow(false)).toBe(false);
  });

  it('ignores a non-boolean report (keeps the current state)', () => {
    expect(fullscreenStateFromWindow(null)).toBeNull();
    expect(fullscreenStateFromWindow(undefined)).toBeNull();
  });
});

describe('toolbar fullscreen toggle', () => {
  const workspace = readFileSync(
    join(process.cwd(), 'src', 'components', 'workspace', 'DizerWorkspace.tsx'),
    'utf8'
  );

  it('renders a toggle that shares the controller with F11', () => {
    expect(workspace).toContain('toggleFullscreen');
    expect(workspace).toContain('ws-fullscreen-toggle');
    expect(workspace).toContain('useFullscreenHotkeys');
  });

  it('places the toggle next to RESET LAYOUT', () => {
    const reset = workspace.indexOf('ws-reset-layout');
    const full = workspace.indexOf('ws-fullscreen-toggle');
    expect(reset).toBeGreaterThan(-1);
    expect(full).toBeGreaterThan(reset);
  });
});

/**
 * Beta 0.1.7 responsiveness pass: the toggle must feel immediate. These are source-level
 * assertions because the hook needs a Tauri window to run; they pin the two mechanisms that
 * make it responsive and safe — the OPTIMISTIC state update and the IN-FLIGHT guard — so a
 * later refactor cannot quietly remove either.
 */
describe('fullscreen responsiveness (Beta 0.1.7)', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'platform', 'fullscreen.ts'), 'utf8');

  it('updates the UI state optimistically before awaiting the window call', () => {
    // The optimistic set must appear BEFORE the setFullscreen await, so the toggle repaints
    // on the same frame as the keypress rather than after an IPC round-trip.
    const optimistic = source.indexOf('setIsFullscreen(next)');
    const awaited = source.indexOf('setFullscreen(next)');
    expect(optimistic).toBeGreaterThan(-1);
    expect(awaited).toBeGreaterThan(-1);
    expect(optimistic).toBeLessThan(awaited);
  });

  it('guards against a concurrent double-toggle with an in-flight flag', () => {
    expect(source).toContain('inFlightRef');
    expect(source).toContain('if (inFlightRef.current) return');
  });

  it('reverts the optimistic state to the last CONFIRMED value on failure', () => {
    expect(source).toContain('confirmedRef');
    expect(source).toContain('setIsFullscreen(confirmedRef.current)');
  });
});
