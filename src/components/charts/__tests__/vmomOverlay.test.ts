/// <reference types="node" />
/**
 * Beta 0.1.8 — the PARTICIPATION TREND inside the 1-minute overlay.
 *
 * The overlay must expose the trend as its own payload, computed over COMPLETED bars with the
 * forming bar entering only as a provisional endpoint. This replaces the old VMOM payload.
 */

import { describe, expect, it } from 'vitest';
import { etWallToMs, ET_TIME_ZONE } from '../../../indicators/session';
import type { CandleBar } from '../../../types/marketData';
import { buildVolume1mOverlay } from '../volume1mOverlay';

const et = (minute: number): number => etWallToMs(2026, 9, 21, 9, 30, ET_TIME_ZONE) + minute * 60_000;
const bar = (v: number, minute: number): CandleBar => ({
  symbol: 'SPY',
  timeframe: '1m',
  timestamp: et(minute),
  open: 100,
  high: 100.1,
  low: 99.9,
  close: 100,
  volume: v,
  source: 'test',
});

describe('buildVolume1mOverlay — participation trend payload', () => {
  it('exposes a participation series separate from rvol', () => {
    // A geometrically rising tape -> participation clearly increasing.
    const bars = Array.from({ length: 80 }, (_, i) => bar(Math.round(1000 * Math.pow(1.1, i)), i));
    const overlay = buildVolume1mOverlay(bars, { participation: { recentWindow: 6, priorWindow: 6, minBars: 14 } });
    expect(overlay).not.toBeNull();
    expect(overlay!.participation).toBeDefined();
    expect(overlay!.participation.points.length).toBe(80);
    expect(overlay!.rvol).toBeDefined();
    expect(overlay!.participation.state).toBe('INCREASING');
  });

  it('excludes the forming bar from the confirmed line', () => {
    const completed = Array.from({ length: 40 }, (_, i) => bar(1000 + i * 40, i));
    const forming = bar(10, 40); // 10 shares so far this minute
    const nowMs = et(40) + 30_000; // 30s into the forming minute
    const overlay = buildVolume1mOverlay([...completed, forming], {
      live: { prints: [], nowMs },
      participation: { recentWindow: 6, priorWindow: 6, minBars: 14 },
    });
    expect(overlay).not.toBeNull();
    // Confirmed points cover the completed bars only.
    expect(overlay!.participation.points.length).toBe(40);
  });

  it('does not expose the removed vmom payloads', () => {
    const bars = Array.from({ length: 40 }, (_, i) => bar(1000, i));
    const overlay = buildVolume1mOverlay(bars, {});
    expect(overlay).not.toBeNull();
    expect((overlay as unknown as { vmom?: unknown }).vmom).toBeUndefined();
    expect((overlay as unknown as { vmomV2?: unknown }).vmomV2).toBeUndefined();
  });
});
