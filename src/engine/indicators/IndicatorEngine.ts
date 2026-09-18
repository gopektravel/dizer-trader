/**
 * Paper Party — Technical Indicator Engine
 * 
 * High-performance, pure calculations for intraday day-trading metrics:
 * - Volume Weighted Average Price (VWAP)
 * - Relative Volume (RVOL)
 * - Average True Range (ATR)
 * - High of Day (HOD) & Low of Day (LOD)
 */

import { CandleBar } from '../../types/marketData';
import { ActiveTickerStats, VWAPPoint } from '../../types/indicators';

export class IndicatorEngine {
  /**
   * Computes intraday cumulative VWAP points from a list of 1-minute bars.
   */
  public static calculateVWAP(bars: CandleBar[]): VWAPPoint[] {
    let cumulativeTypicalVolume = 0;
    let cumulativeVolume = 0;
    const vwapPoints: VWAPPoint[] = [];

    for (const bar of bars) {
      const typicalPrice = (bar.high + bar.low + bar.close) / 3;
      cumulativeTypicalVolume += typicalPrice * bar.volume;
      cumulativeVolume += bar.volume;

      const vwap = cumulativeVolume > 0 ? cumulativeTypicalVolume / cumulativeVolume : bar.close;

      vwapPoints.push({
        timestamp: bar.timestamp,
        vwap: Number(vwap.toFixed(2)),
        cumulativeVolume,
        cumulativeTypicalVolume,
      });
    }

    return vwapPoints;
  }

  /**
   * Computes Average True Range (ATR) over a given period (default 14).
   */
  public static calculateATR(bars: CandleBar[], period: number = 14): number {
    if (bars.length < 2) return 0;

    const trueRanges: number[] = [];
    for (let i = 1; i < bars.length; i++) {
      const current = bars[i];
      const previous = bars[i - 1];

      const tr = Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      );
      trueRanges.push(tr);
    }

    if (trueRanges.length === 0) return 0;
    const slice = trueRanges.slice(-period);
    const sum = slice.reduce((acc, val) => acc + val, 0);
    return Number((sum / slice.length).toFixed(2));
  }

  /**
   * Computes Relative Volume (RVOL) ratio.
   * Compares today's current volume up to current minute vs. average expected volume.
   */
  public static calculateRVOL(currentVolume: number, historicalAverageVolume: number): number {
    if (historicalAverageVolume <= 0) return 1.0;
    const ratio = currentVolume / historicalAverageVolume;
    return Number(ratio.toFixed(2));
  }

  /**
   * Computes High of Day (HOD) and Low of Day (LOD) from intraday bars.
   */
  public static calculateHODLOD(bars: CandleBar[]): { hod: number; lod: number } {
    if (bars.length === 0) return { hod: 0, lod: 0 };

    let hod = -Infinity;
    let lod = Infinity;

    for (const bar of bars) {
      if (bar.high > hod) hod = bar.high;
      if (bar.low < lod) lod = bar.low;
    }

    return {
      hod: hod === -Infinity ? 0 : Number(hod.toFixed(2)),
      lod: lod === Infinity ? 0 : Number(lod.toFixed(2)),
    };
  }

  /**
   * Computes composite snapshot metrics for an active ticker.
   */
  public static aggregateTickerStats(symbol: string, bars: CandleBar[]): ActiveTickerStats {
    if (bars.length === 0) {
      return {
        symbol: symbol.toUpperCase(),
        vwap: 0,
        rvol: 1.0,
        atr: 0,
        hod: 0,
        lod: 0,
        totalVolume: 0,
        lastUpdated: Date.now(),
      };
    }

    const vwapPoints = this.calculateVWAP(bars);
    const lastVwap = vwapPoints.length > 0 ? vwapPoints[vwapPoints.length - 1].vwap : 0;
    const { hod, lod } = this.calculateHODLOD(bars);
    const atr = this.calculateATR(bars, 14);
    const totalVolume = bars.reduce((sum, b) => sum + b.volume, 0);
    const rvol = this.calculateRVOL(totalVolume, 5000000); // Baseline benchmark

    return {
      symbol: symbol.toUpperCase(),
      vwap: lastVwap,
      rvol,
      atr,
      hod,
      lod,
      totalVolume,
      lastUpdated: Date.now(),
    };
  }
}
