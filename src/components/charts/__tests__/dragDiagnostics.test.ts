/**
 * TASK 2 — drag diagnostics must be able to prove an overlay swallowed a press.
 *
 * The decisive evidence for "the second drag does nothing" is a capture-phase
 * press (recorded BEFORE any child can stopPropagation) with no matching
 * bubble-phase `pointerdownCount` bump. These tests pin the bounded press log.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  dragDiagnosticsEnabled,
  dragDiagnosticsSnapshot,
  recordDragPress,
  setDragDiagnosticsEnabled,
} from '../dragDiagnostics';

afterEach(() => {
  setDragDiagnosticsEnabled(false);
});

describe('dragDiagnostics press log', () => {
  it('is OFF by default and records nothing', () => {
    expect(dragDiagnosticsEnabled()).toBe(false);
    recordDragPress({ targetTag: 'div', targetClass: 'kl-inspector', insideOverlay: 'kl-inspector', pointerId: 1, x: 1, y: 2 });
    expect(dragDiagnosticsSnapshot().presses).toHaveLength(0);
  });

  it('logs capture-phase presses, including overlay-swallowed ones', () => {
    setDragDiagnosticsEnabled(true);
    recordDragPress({ targetTag: 'div', targetClass: 'kl-inspector', insideOverlay: 'kl-inspector', pointerId: 7, x: 20, y: 20 });
    recordDragPress({ targetTag: 'div', targetClass: 'chart-svg-wrap', insideOverlay: null, pointerId: 7, x: 300, y: 200 });
    const snap = dragDiagnosticsSnapshot();
    expect(snap.presses).toHaveLength(2);
    expect(snap.presses[0].insideOverlay).toBe('kl-inspector');
    expect(snap.presses[1].insideOverlay).toBeNull();
  });

  it('keeps the press log bounded', () => {
    setDragDiagnosticsEnabled(true);
    for (let i = 0; i < 120; i += 1) {
      recordDragPress({ targetTag: 'div', targetClass: '', insideOverlay: null, pointerId: 1, x: i, y: i });
    }
    const snap = dragDiagnosticsSnapshot();
    expect(snap.presses).toHaveLength(40);
    expect(snap.presses[39].x).toBe(119);
  });

  it('resets the press log when diagnostics are turned off', () => {
    setDragDiagnosticsEnabled(true);
    recordDragPress({ targetTag: 'div', targetClass: '', insideOverlay: null, pointerId: 1, x: 1, y: 1 });
    expect(dragDiagnosticsSnapshot().presses).toHaveLength(1);
    setDragDiagnosticsEnabled(false);
    setDragDiagnosticsEnabled(true);
    expect(dragDiagnosticsSnapshot().presses).toHaveLength(0);
  });
});
