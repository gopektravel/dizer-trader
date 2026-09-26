/**
 * Paper Party — Data Sources Status Hook (M6)
 *
 * Mirrors the NON-React `MarketDataSubscriptionManager` provider-health snapshot into
 * React for the Data Sources control, and bridges manual routing overrides through the
 * manager (so a UI change REALLY re-routes subscriptions — never just text).
 *
 * Refreshes on: provider-health events (routing changes / connection changes) and a
 * light poll so LIVE→STALE freshness transitions stay visible without a fixed "fake"
 * latency model.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { MarketDataSubscriptionManager } from '../market-data/MarketDataSubscriptionManager';
import type { CapabilityOverride } from '../market-data/CapabilityRouting';
import type { DataSourcesSnapshot, MarketDataCapability } from '../types/marketData';

export interface DataSourceControls {
  data: DataSourcesSnapshot | null;
  setCapOverride: (capability: MarketDataCapability, choice: CapabilityOverride) => void;
  setBarsOverride: (choice: CapabilityOverride) => void;
}

const REFRESH_POLL_MS = 5000;

export function useDataSourceStatus(manager: MarketDataSubscriptionManager): DataSourceControls {
  const [data, setData] = useState<DataSourcesSnapshot | null>(null);
  const managerRef = useRef(manager);
  managerRef.current = manager;

  const refresh = useCallback(() => {
    setData(managerRef.current.getProviderHealth());
  }, []);

  useEffect(() => {
    refresh();
    const unsubs = [
      managerRef.current.onProviderHealthChange(refresh),
      managerRef.current.onSupplyChange(refresh),
      managerRef.current.getRouting().onChange(refresh),
    ];
    const poll = window.setInterval(refresh, REFRESH_POLL_MS);
    return () => {
      unsubs.forEach((unsub) => unsub());
      window.clearInterval(poll);
    };
  }, [refresh]);

  const setCapOverride = useCallback((capability: MarketDataCapability, choice: CapabilityOverride) => {
    managerRef.current.setCapabilityOverride(capability, choice);
  }, []);

  const setBarsOverride = useCallback((choice: CapabilityOverride) => {
    managerRef.current.setBarsOverride(choice);
  }, []);

  return { data, setCapOverride, setBarsOverride };
}