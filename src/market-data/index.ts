/**
 * Paper Party — Market Data Subsystem Index
 *
 * Full M4C surface: provider contract + CapabilityRouter, the capability-routed
 * registry, the symbol-lifecycle subscription manager, and every concrete provider
 * (Alpaca L1/bars primary-backup, Moomoo/OpenD REALTIME L1+L2+trades primary,
 * Webull L1 backup). Routing is per-CAPABILITY via the registry's preference
 * resolution — never by vendor name — and every provider honestly declares what it
 * can and cannot deliver (`getCapabilities()`), including honest DELAYED/UNAVAILABLE
 * quality and level-of-safety-safe depth.
 */

export * from './MarketDataProvider';
export * from './alpaca/AlpacaMarketDataProvider';
export * from './alpaca/types';
export * from './moomoo/MoomooMarketDataProvider';
export * from './moomoo/types';
export * from './webull/WebullMarketDataProvider';
export * from './webull/types';
export * from './MarketDataSubscriptionManager';
export type {
  MarketDataCapability,
  MarketDataCapabilities,
  CapabilitySupply,
  CompositeMarketDataStatus,
  MarketDataProviderStatus,
  DayContextSnapshot,
} from '../types/marketData';
