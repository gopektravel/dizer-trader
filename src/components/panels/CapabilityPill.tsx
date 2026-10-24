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
  /** If true, a valid data series exists. Downgrades ERROR to STALE since data is usable. */
  hasBars?: boolean;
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

export const CapabilityPill: React.FC<CapabilityPillProps> = ({ item, hasBars }) => {
  const state = resolvePill(item, hasBars);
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

function resolvePill(item: CapabilitySupply | null, hasBars = false): {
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
  // If we HAVE bars (from a previous successful fetch), downgrade to STALE since
  // the data is usable even if the last fetch failed.
  if (item.errorMessage) {
    if (hasBars) {
      return {
        kind: 'STALE',
        label: `STALE`,
        title: `Last fetch failed but historical data is available: ${item.errorMessage}`,
      };
    }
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
      title: `Supplier '${supplier}' connected but no data within the staleness window.${item.note ? `\n${item.note}` : ''}`,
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
      title: `${item.capability} subscribed via '${supplier}' — awaiting the first genuine data delivery.${item.note ? `\n${item.note}` : ''}`,
    };
  }
  if (item.quality === 'REALTIME') {
    return { kind: 'LIVE', label: `LIVE`, title: `Real-time ${item.capability} via ${supplier}.${item.note ? `\n${item.note}` : ''}` };
  }
  return { kind: 'DELAYED', label: `DELAYED`, title: `Delayed ${item.capability} via ${supplier}.${item.note ? `\n${item.note}` : ''}` };
}

/**
 * QUIET HEALTH (interface cleanup pass)
 *
 * The trader's rule: a NORMAL feed must be visually silent, an ABNORMAL one must be
 * obvious. A pill that permanently prints `LIVE` / `CONNECTED` is the exact opposite —
 * it spends a word on the expected case and says nothing when it matters.
 *
 * This maps the SAME resolved state (no new inference) onto a four-tone indicator:
 *   ok    green/cyan dot, NO word   — LIVE, or connected-and-awaiting-first-delivery
 *   warn  amber dot, word shown      — STALE / DELAYED (and NO DATA: amber dot, no word,
 *                                      because the panel body already prints the reason)
 *   error red dot, word shown        — a request genuinely failed
 *   off   muted dot, word shown only for a DECLARED-but-dead supplier; a capability
 *         nobody has declared yet is a muted dot with no word (startup is not an error)
 *
 * `title` always carries the full sentence, so removing the permanent word removes no
 * information — it moves it one hover away.
 */
export type SupplyHealthTone = 'ok' | 'warn' | 'error' | 'off';

export interface SupplyHealth {
  kind: keyof typeof PILL_STYLES;
  tone: SupplyHealthTone;
  /** The permanent word. '' means the healthy/undeclared state prints nothing. */
  label: string;
  /** Full detail, always present, rendered as the tooltip. */
  title: string;
}

export function resolveSupplyHealth(item: CapabilitySupply | null, hasBars = false): SupplyHealth {
  const pill = resolvePill(item, hasBars);
  switch (pill.kind) {
    case 'LIVE':
      return { ...pill, tone: 'ok', label: '' };
    case 'LOADING':
      // Includes the connected-awaiting-first-delivery case: healthy plumbing, no claim.
      return { ...pill, tone: 'ok', label: '' };
    case 'NODATA':
      // Honest "delivered nothing", but the panel body owns the explanation.
      return { ...pill, tone: 'warn', label: '' };
    case 'DELAYED':
      return { ...pill, tone: 'warn', label: 'DELAYED' };
    case 'STALE':
      return { ...pill, tone: 'warn', label: 'STALE' };
    case 'ERROR':
      return { ...pill, tone: 'error', label: 'ERROR' };
    case 'UNAVAILABLE':
      return { ...pill, tone: 'off', label: 'UNAVAILABLE' };
    case 'WAITING':
      // Nothing declared this capability yet — startup, not a fault.
      return { ...pill, tone: 'off', label: '' };
    default:
      // `PILL_STYLES` is a string-keyed record, so the switch cannot be proven
      // exhaustive. An unrecognised kind is treated as "no claim to make".
      return { ...pill, tone: 'off', label: '' };
  }
}

/**
 * The quiet indicator. Normal state is a bare dot; only abnormal states add a word.
 * `detail` is appended to the tooltip for the panel's own extra context (age, count…).
 */
export const SupplyHealthDot: React.FC<CapabilityPillProps & { className?: string; detail?: string }> = ({
  item,
  hasBars,
  className,
  detail,
}) => {
  const health = resolveSupplyHealth(item, hasBars);
  const style = PILL_STYLES[health.kind];
  return (
    <span
      className={`supply-health supply-health-${health.tone}${className ? ` ${className}` : ''}`}
      title={detail ? `${health.title}\n${detail}` : health.title}
      data-tone={health.tone}
    >
      <span className="supply-health-dot" style={{ backgroundColor: style.fg }} />
      {health.label ? <span className="supply-health-label">{health.label}</span> : null}
    </span>
  );
};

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
