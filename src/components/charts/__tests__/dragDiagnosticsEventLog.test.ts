/// <reference types="node" />
/**
 * Beta 0.1.18 — drag diagnostics event log.
 *
 * The native failures were all ORDERING questions (a press with no drag, a drag
 * with no commit, a delete click with no store call), which the summary counters
 * cannot answer. The bounded ordered log is what carries that evidence into the
 * Copy Report, so it gets its own unit pins: bounded, ordered, off by default.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import {
  bumpChartMount,
  dragDiagnosticsEnabled,
  dragDiagnosticsSnapshot,
  recordDragEvent,
  setDragDiagnosticsEnabled,
} from '../dragDiagnostics';

describe('dragDiagnostics event log', () => {
  beforeEach(() => setDragDiagnosticsEnabled(false));

  it('is inert unless explicitly enabled', () => {
    expect(dragDiagnosticsEnabled()).toBe(false);
    recordDragEvent('pointerdown', 'x=1');
    expect(dragDiagnosticsSnapshot().events).toHaveLength(0);
  });

  it('counts mounts even while off, so a late toggle still reports reality', () => {
    // A user who switches diagnostics ON after the charts mounted must not be
    // shown `mounts: 0` — that is precisely the "instance was recreated"
    // failure mode becoming invisible.
    bumpChartMount(1, false);
    setDragDiagnosticsEnabled(true);
    const snap = dragDiagnosticsSnapshot();
    expect(snap.chartMounts).toBeGreaterThanOrEqual(1);
    // No event line was written for it, because logging was off at the time.
    expect(snap.events.filter((e) => e.kind === 'chart-mount')).toHaveLength(0);
  });

  it('records events in order, newest last', () => {
    setDragDiagnosticsEnabled(true);
    recordDragEvent('pointerdown', 'y=10');
    recordDragEvent('capture-acquired', 'pointerId=1');
    recordDragEvent('drag-start', 'level=L1');
    recordDragEvent('drag-commit', 'L1 450 -> 451');
    const snap = dragDiagnosticsSnapshot();
    expect(snap.events.map((e) => e.kind)).toEqual([
      'pointerdown',
      'capture-acquired',
      'drag-start',
      'drag-commit',
    ]);
    expect(snap.events[0].detail).toBe('y=10');
  });

  it('stays bounded', () => {
    setDragDiagnosticsEnabled(true);
    for (let i = 0; i < 500; i++) recordDragEvent('pointermove', `i=${i}`);
    const events = dragDiagnosticsSnapshot().events;
    expect(events.length).toBeLessThanOrEqual(80);
    // Newest last: the survivors are the most recent.
    expect(events[events.length - 1].detail).toBe('i=499');
  });

  it('counts mount and unmount', () => {
    setDragDiagnosticsEnabled(true);
    const before = dragDiagnosticsSnapshot().chartMounts;
    bumpChartMount(1, true);
    bumpChartMount(1, true);
    bumpChartMount(-1, true);
    const snap = dragDiagnosticsSnapshot();
    expect(snap.chartMounts).toBe(before + 2);
    expect(snap.chartUnmounts).toBeGreaterThanOrEqual(1);
  });

  it('records a mount event when logging is requested', () => {
    setDragDiagnosticsEnabled(true);
    bumpChartMount(1, true);
    expect(dragDiagnosticsSnapshot().events.filter((e) => e.kind === 'chart-mount')).toHaveLength(1);
  });

  it('toggling off clears the log so a session is unambiguous', () => {
    setDragDiagnosticsEnabled(true);
    recordDragEvent('pointerdown', 'x=1');
    setDragDiagnosticsEnabled(false);
    setDragDiagnosticsEnabled(true);
    expect(dragDiagnosticsSnapshot().events).toHaveLength(0);
    expect(dragDiagnosticsSnapshot().enabled).toBe(true);
  });

  it('exposes the fields the Copy Report renders', () => {
    setDragDiagnosticsEnabled(true);
    const snap = dragDiagnosticsSnapshot();
    for (const key of ['events', 'chartMounts', 'chartUnmounts', 'chartLabel', 'presses']) {
      expect(Object.prototype.hasOwnProperty.call(snap, key)).toBe(true);
    }
  });
});
