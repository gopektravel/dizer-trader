/**
 * Paper Party — Indicator Engine Types
 * Pure types for VWAP, RVOL, ATR, HOD, and LOD technical calculations.
 */

export interface VWAPPoint {
  timestamp: number;
  vwap: number;
  cumulativeVolume: number;
  cumulativeTypicalVolume: number;
}

export interface RVOLPoint {
  symbol: string;
  currentVolume: number;
  expectedVolumeAtTime: number;
  rvolRatio: number; // e.g. 2.4x
}

export interface ATRPoint {
  period: number;
  value: number;
}

export interface HODLODPoint {
  symbol: string;
  highOfDay: number;
  lowOfDay: number;
  highTimestamp?: number;
  lowTimestamp?: number;
}

export interface ActiveTickerStats {
  symbol: string;
  vwap: number;
  /** Relative volume vs the configured baseline. Null when no baseline is configured. */
  rvol: number | null;
  atr: number;
  hod: number;
  lod: number;
  totalVolume: number;
  lastUpdated: number;
}
