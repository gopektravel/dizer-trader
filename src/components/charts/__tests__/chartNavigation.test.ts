/// <reference types="node" />
/**
 * Beta 0.1.9 — CHART NAVIGATION (pure decision + pure geometry).
 *
 * The keyboard commands must be deterministic, must not fire while typing, and must not collide
 * with the ticker entry (letters / Ctrl+K), fullscreen (F11 / Escape) or the chart's own vertical
 * price-zoom keys (`+ / - / 0`).
 */
import { describe, expect, it } from 'vitest';
import {
  chartNavAction,
  changeTimeZoom,
  scrollStepBars,
  scrollViewBySteps,
  MIN_TIME_ZOOM_BARS,
} from '../chartNavigation';

const key = (over: Partial<Parameters<typeof chartNavAction>[0]> = {}) => ({
  key: '',
  ctrlKey: false,
  shiftKey: false,
  metaKey: false,
  altKey: false,
  defaultPrevented: false,
  editableTarget: false,
  ...over,
});

describe('chartNavAction', () => {
  it('Ctrl + Plus / Ctrl + Minus zoom the time axis', () => {
    expect(chartNavAction(key({ key: '+', ctrlKey: true }))).toBe('zoomIn');
    expect(chartNavAction(key({ key: '=', ctrlKey: true }))).toBe('zoomIn');
    expect(chartNavAction(key({ key: '-', ctrlKey: true }))).toBe('zoomOut');
  });

  it('arrows scroll, Shift + arrows scroll fast', () => {
    expect(chartNavAction(key({ key: 'ArrowLeft' }))).toBe('scrollBackward');
    expect(chartNavAction(key({ key: 'ArrowRight' }))).toBe('scrollForward');
    expect(chartNavAction(key({ key: 'ArrowLeft', shiftKey: true }))).toBe('scrollBackwardFast');
    expect(chartNavAction(key({ key: 'ArrowRight', shiftKey: true }))).toBe('scrollForwardFast');
  });

  it('never fires while typing in a text or numeric field', () => {
    expect(chartNavAction(key({ key: 'ArrowLeft', editableTarget: true }))).toBeNull();
    expect(chartNavAction(key({ key: '+', ctrlKey: true, editableTarget: true }))).toBeNull();
    expect(chartNavAction(key({ key: 'ArrowRight', shiftKey: true, editableTarget: true }))).toBeNull();
  });

  it('respects a handler that already consumed the event', () => {
    expect(chartNavAction(key({ key: 'ArrowLeft', defaultPrevented: true }))).toBeNull();
  });

  it('refuses Alt and Meta combos (OS / browser navigation)', () => {
    expect(chartNavAction(key({ key: 'ArrowLeft', altKey: true }))).toBeNull();
    expect(chartNavAction(key({ key: 'ArrowRight', metaKey: true }))).toBeNull();
    expect(chartNavAction(key({ key: '+', ctrlKey: true, metaKey: true }))).toBeNull();
  });

  it('does not swallow other Ctrl combos (ticker entry, save, …)', () => {
    expect(chartNavAction(key({ key: 'k', ctrlKey: true }))).toBeNull();
    expect(chartNavAction(key({ key: 's', ctrlKey: true }))).toBeNull();
  });

  it('leaves the chart-local vertical price-zoom keys alone', () => {
    // `+`, `-` and `0` WITHOUT Ctrl are the chart's own PRICE zoom, handled chart-locally. This
    // module must not intercept them.
    expect(chartNavAction(key({ key: '+', shiftKey: true }))).toBeNull();
    expect(chartNavAction(key({ key: '-' }))).toBeNull();
    expect(chartNavAction(key({ key: '0' }))).toBeNull();
  });

  it('ignores every unrelated key', () => {
    for (const k of ['a', 'Enter', 'Tab', 'F11', 'Escape', ' ', 'Home', 'ArrowUp', 'ArrowDown']) {
      expect(chartNavAction(key({ key: k })), k).toBeNull();
    }
  });
});

describe('changeTimeZoom', () => {
  it('zooms in by shrinking the visible count, and out by growing it', () => {
    expect(changeTimeZoom({ count: 200 }, 'in', 4000)).toBeLessThan(200);
    expect(changeTimeZoom({ count: 200 }, 'out', 4000)).toBeGreaterThan(200);
  });

  it('never crosses the readable floor or the loaded maximum', () => {
    expect(changeTimeZoom({ count: 30 }, 'in', 390)).toBeGreaterThanOrEqual(MIN_TIME_ZOOM_BARS);
    expect(changeTimeZoom({ count: 390 }, 'out', 390)).toBe(390);
    expect(changeTimeZoom({ count: 500 }, 'out', 390)).toBeLessThanOrEqual(390);
  });

  it('a zoom at a bound is an honest no-op, not a fake move', () => {
    expect(changeTimeZoom({ count: MIN_TIME_ZOOM_BARS }, 'in', 390)).toBe(MIN_TIME_ZOOM_BARS);
    expect(changeTimeZoom({ count: 390 }, 'out', 390)).toBe(390);
  });

  it('a mid-range zoom always changes the count', () => {
    expect(changeTimeZoom({ count: 200 }, 'in', 4000)).not.toBe(200);
    expect(changeTimeZoom({ count: 200 }, 'out', 4000)).not.toBe(200);
  });
});

describe('scrollViewBySteps', () => {
  it('clamps to the loaded history', () => {
    expect(scrollViewBySteps({ count: 100, start: 10 }, -50, 500)).toEqual({ count: 100, start: 0 });
    expect(scrollViewBySteps({ count: 100, start: 400 }, 200, 500)).toEqual({ count: 100, start: 500 });
    expect(scrollViewBySteps({ count: 100, start: 100 }, 0, 500)).toEqual({ count: 100, start: 100 });
  });

  it('unpins a pinned view rather than scrolling into nothing', () => {
    // While pinned the window already shows the newest bars, so a backward scroll stays put.
    expect(scrollViewBySteps({ count: 100, start: null }, -50, 500).start).toBeNull();
    // A forward scroll from a pinned view lands at the newest allowed start.
    expect(scrollViewBySteps({ count: 100, start: null }, 50, 500).start).toBe(500);
  });
});

describe('scrollStepBars', () => {
  it('is half a window, at least one bar', () => {
    expect(scrollStepBars(400)).toBe(200);
    expect(scrollStepBars(1)).toBe(1);
  });
});
