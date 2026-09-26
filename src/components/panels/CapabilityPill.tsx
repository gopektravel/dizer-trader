/**
 * Paper Party — Capability Supply Pill
 *
 * Renders the honest live supply state for ONE capability (from the manager's
 * `getSupplyStatus()`). Never synthesizes: UNAVAILABLE means exactly "no connected
 * provider is delivering this capability right now".
 */

import React from 'react';
import type { CapabilitySupply } from '../../types/marketData';

export interface CapabilityPillProps {
  item: CapabilitySupply | null;
}

const PILL_STYLES: Record<string, { fg: string; border: string; bg: string }> = {
  LIVE: { fg: 'var(--color-green)', border: 'rgba(0,200,83,0.45)', bg: 'rgba(0,200,83,0.12)' },
  DELAYED: { fg: '#f59e0b', border: 'rgba(245,158,11,0.45)', bg: 'rgba(245,158,11,0.1)' },
  STALE: { fg: '#f59e0b', border: 'rgba(245,158,11,0.45)', bg: 'rgba(245,158,11,0.1)' },
  UNAVAILABLE: { fg: 'var(--color-red)', border: 'rgba(255,59,48,0.4)', bg: 'rgba(255,59,48,0.1)' },
  ERROR: { fg: 'var(--color-red)', border: 'rgba(255,59,48,0.55)', bg: 'rgba(255,59,48,0.16)' },
  WAITING: { fg: 'var(--text-muted)', border: 'var(--border-mid)', bg: 'var(--bg-subpanel)' },
  LOADING: { fg: 'var(--color-cyan)', border: 'rgba(56,189,248,0.4)', bg: 'rgba(56,189,248,0.08)' },
  NODATA: { fg: 'var(--color-paper)', border: 'rgba(245,158,11,0.35)', bg: 'rgba(245,158,11,0.08)' },
};

export const CapabilityPill: React.FC<CapabilityPillProps> = ({ item }) => {
  const state = resolvePill(item);
  const style = PILL_STYLES[state.kind];
  return (
    <span
      className="capability-pill font-mono"
      style={{
        color: style.fg,
        borderColor: style.border,
        backgroundColor: style.bg,
      }}
      title={state.title}
    >
      <span className="capability-dot" style={{ backgroundColor: style.fg }} />
      {state.label}
    </span>
  );
};

function resolvePill(item: CapabilitySupply | null): {
  kind: keyof typeof PILL_STYLES;
  label: string;
  title: string;
} {
  if (!item) {
    return { kind: 'LOADING', label: 'LOADING', title: 'Establishing subscription…' };
  }
  const supplier = item.supplier;
  if (item.quality === 'UNAVAILABLE' || !item.connected) {
    if (!supplier) {
      return {
        kind: 'WAITING',
        label: 'UNAVAILABLE',
        title: item.note ?? `No connected provider delivers this capability.`,
      };
    }
    return {
      kind: 'UNAVAILABLE',
      label: `UNAVAILABLE`,
      title: item.note ?? `Supplier '${supplier}' cannot deliver right now.`,
    };
  }
  // A REQUEST for this capability FAILED (provider/protocol/request/pagination)
  // and delivered nothing. This is ERROR, never NO DATA — an honest empty result
  // (emptyResolved) is a successful delivery of zero bars, which is different.
  if (item.errorMessage) {
    return {
      kind: 'ERROR',
      label: `ERROR`,
      title: item.errorMessage,
    };
  }
  if (item.stale) {
    return {
      kind: 'STALE',
      label: `STALE`,
      title: `Supplier '${supplier}' connected but no data within the staleness window.`,
    };
  }
  // The provider positively resolved this with NO delivery (e.g. valid symbol lacking
  // entitlement). Honest NO DATA beats an infinite "LOADING".
  if (item.emptyResolved) {
    return {
      kind: 'NODATA',
      label: 'NO DATA',
      title: item.note ?? `${item.capability} resolved with no data delivered for this symbol.`,
    };
  }
  // Connected + subscribed, but NO data observed yet — LIVE would be a lie.
  if (item.lastDataAtMs === undefined) {
    return {
      kind: 'LOADING',
      label: `CONNECTED`,
      title: `${item.capability} subscribed via '${supplier}' — awaiting the first genuine data delivery.`,
    };
  }
  if (item.quality === 'REALTIME') {
    return { kind: 'LIVE', label: `LIVE`, title: `Real-time ${item.capability} via ${supplier}.` };
  }
  return { kind: 'DELAYED', label: `DELAYED`, title: `Delayed ${item.capability} via ${supplier}.` };
}

export function findSupply(
  supply: CapabilitySupply[],
  capability: CapabilitySupply['capability']
): CapabilitySupply {
  return supply.find((s) => s.capability === capability) ?? {
    capability,
    supplier: null,
    connected: false,
    quality: 'UNAVAILABLE',
    stale: false,
  };
}