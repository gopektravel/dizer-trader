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
  /** RECONNECT ALL DATA — recovers every provider in parallel and re-seeds (M7). */
  recoverAll: () => Promise<void>;
  /** Per-provider [RETRY] — bypasses any remaining backoff for one provider (M7). */
  recoverProvider: (name: string) => Promise<void>;
  /** Providers currently reconnecting or waiting on an automatic retry. */
  recoveringProviders: string[];
  /** True while the RECONNECT ALL DATA action is in flight. */
  recoveringAll: boolean;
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

  const recoverAll = useCallback(async () => {
    await managerRef.current.reconnectAll();
    refresh();
  }, [refresh]);

  const recoverProvider = useCallback(async (name: string) => {
    await managerRef.current.recoverProvider(name);
    refresh();
  }, [refresh]);

  return {
    data,
    setCapOverride,
    setBarsOverride,
    recoverAll,
    recoverProvider,
    recoveringProviders: data?.recovering ?? [],
    recoveringAll: data?.recoveringAll ?? false,
  };
}