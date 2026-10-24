/// <reference types="node" />
/**
 * Beta 0.1.8 — interaction-performance regressions.
 *
 * Two structural guarantees that, if broken, reintroduce the lag this release fixed:
 *   1. the market-data → React path is COALESCED into one rAF flush, not one setState per event;
 *   2. the volume overlay reuses a cached completed-bar base instead of rebuilding everything.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const hook = readFileSync(
  join(process.cwd(), 'src', 'hooks', 'useTradingWorkspaceData.ts'),
  'utf8'
);
const hookCode = hook.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const overlay = readFileSync(
  join(process.cwd(), 'src', 'components', 'charts', 'volume1mOverlay.ts'),
  'utf8'
);
const overlayCode = overlay.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

describe('market-data → React coalescing', () => {
  it('event handlers stash into a pending ref and schedule a rAF, not a direct setState', () => {
    expect(hookCode).toContain('pendingRef');
    expect(hookCode).toContain('scheduleFlush');
    expect(hookCode).toContain('requestAnimationFrame');
    // The old per-event direct setState calls must be gone.
    expect(hookCode).not.toContain('setQuote(q)');
    expect(hookCode).not.toContain('setTrades(prints)');
    expect(hookCode).not.toContain('setOneMinuteBars(nextBars)');
  });

  it('the flush batches all channels into one render', () => {
    const start = hookCode.indexOf('flushRef.current = ()');
    expect(start).toBeGreaterThan(-1);
    const block = hookCode.slice(start, start + 700);
    expect(block).toContain('setQuote');
    expect(block).toContain('setOneMinuteBars');
    expect(block).toContain('setTrades');
    expect(block).toContain('setDepth');
  });

  it('cancels the queued flush on unmount', () => {
    expect(hookCode).toContain('cancelAnimationFrame(flushRafRef.current)');
  });
});

describe('volume overlay caching', () => {
  it('reuses a cached completed-bar base across ticks', () => {
    expect(overlayCode).toContain('VolumeOverlayCache');
    expect(overlayCode).toContain('cache.key === baseKey');
    expect(overlayCode).toContain('overlayBaseKey');
  });

  it('classifies only the trailing window for the forming bar', () => {
    expect(overlayCode).toContain('confirmation.window + 1');
  });

  it('does not re-run a second full RVOL pass for the projection', () => {
    expect(overlayCode).not.toContain('volumeFor: (bar)');
  });
});
