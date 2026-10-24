/// <reference types="node" />
/**
 * Beta 0.1.9 — LIVE-MARKET DIAGNOSTICS.
 *
 * The instrumentation must be OFF by default (zero overhead), must never fabricate a sample, and
 * must keep its memory bounded no matter how many events arrive.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  elapsedSince,
  liveDiagnosticsEnabled,
  liveDiagnosticsSnapshot,
  liveDiagnosticsSummary,
  recordLiveMetric,
  resetLiveDiagnostics,
  setLiveDiagnosticsEnabled,
} from '../liveDiagnostics';

beforeEach(() => {
  resetLiveDiagnostics();
});

describe('live diagnostics — default off', () => {
  it('records nothing while disabled', () => {
    expect(liveDiagnosticsEnabled()).toBe(false);
    recordLiveMetric('quoteFreshness', 12, 100);
    const snap = liveDiagnosticsSnapshot();
    expect(snap.enabled).toBe(false);
    expect(snap.metrics.quoteFreshness.samples).toBe(0);
  });

  it('elapsedSince returns null while disabled (not a fabricated 0)', () => {
    expect(elapsedSince(1000, 1050)).toBeNull();
  });

  it('turning it on starts recording', () => {
    setLiveDiagnosticsEnabled(true);
    recordLiveMetric('quoteFreshness', 50, 100);
    const stats = liveDiagnosticsSnapshot().metrics.quoteFreshness;
    expect(stats.samples).toBe(1);
    expect(stats.mean).toBe(50);
    expect(stats.min).toBe(50);
    expect(stats.max).toBe(50);
    expect(stats.p95).toBe(50);
    expect(stats.lastAtMs).toBe(100);
  });

  it('a snapshot with no samples reports null statistics, never 0 ms', () => {
    setLiveDiagnosticsEnabled(true);
    const stats = liveDiagnosticsSnapshot().metrics.chartUpdateLatency;
    expect(stats).toEqual({
      samples: 0,
      min: null,
      max: null,
      mean: null,
      p95: null,
      lastAtMs: null,
    });
  });
});

describe('elapsedSince', () => {
  it('measures a real arrival delay', () => {
    setLiveDiagnosticsEnabled(true);
    expect(elapsedSince(1000, 1050)).toBe(50);
  });

  it('clamps a provider clock that is ahead of ours, never a negative latency', () => {
    setLiveDiagnosticsEnabled(true);
    expect(elapsedSince(1050, 1000)).toBe(0);
  });

  it('returns NaN — never 0 — for an unusable provider timestamp', () => {
    setLiveDiagnosticsEnabled(true);
    expect(elapsedSince(null, 1000)).toBeNaN();
    expect(elapsedSince(Number.NaN, 1000)).toBeNaN();
    expect(elapsedSince(1000, Number.NaN)).toBeNaN();
  });
});

describe('bounded memory', () => {
  it('keeps a bounded reservoir no matter how many events arrive', () => {
    setLiveDiagnosticsEnabled(true);
    for (let i = 0; i < 5000; i += 1) {
      recordLiveMetric('candle1mUpdateDelay', i, 1000 + i);
    }
    const stats = liveDiagnosticsSnapshot().metrics.candle1mUpdateDelay;
    // COUNT is exact...
    expect(stats.samples).toBe(5000);
    // ...while the retained reservoir is capped, so the percentile stays an estimate of the
    // whole and the array never grows.
    expect(stats.max).toBeLessThanOrEqual(4999);
    expect(stats.max).toBeGreaterThanOrEqual(4744);
  });
});

describe('summary', () => {
  it('says so plainly when off, and when on with no samples', () => {
    expect(liveDiagnosticsSummary()).toBe('Diagnostics are off.');
    setLiveDiagnosticsEnabled(true);
    expect(liveDiagnosticsSummary()).toBe('Recording is on; no samples yet.');
  });

  it('summarises recorded metrics', () => {
    setLiveDiagnosticsEnabled(true);
    recordLiveMetric('level2Freshness', 10, 1);
    recordLiveMetric('level2Freshness', 20, 2);
    const summary = liveDiagnosticsSummary() ?? '';
    expect(summary).toContain('level2Freshness');
    expect(summary).toContain('n=2');
    expect(summary).toContain('mean=15.0');
  });

  it('does not clear samples when recording is paused', () => {
    setLiveDiagnosticsEnabled(true);
    recordLiveMetric('tradesFreshness', 5, 1);
    setLiveDiagnosticsEnabled(false);
    setLiveDiagnosticsEnabled(true);
    expect(liveDiagnosticsSnapshot().metrics.tradesFreshness.samples).toBe(1);
  });
});
