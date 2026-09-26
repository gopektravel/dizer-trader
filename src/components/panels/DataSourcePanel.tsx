/**
 * Paper Party — Data Sources Control (M6)
 *
 * Compact single-bar surface over the manager's provider-health snapshot:
 *
 *   | PROVIDER | CONNECTION | L1 | T&S | L2 | BARS |   + capability route selects
 *
 * Honesty contract: a capability cell is only ever LIVE/STALE when ACTUAL data recently
 * flowed from that provider; connected-but-unproven shows NOT VERIFIED; undeclared/
 * routed-off caps show UNAVAILABLE. Manual route selects pin a capability to one provider
 * and genuinely re-route subscriptions (unsupported choices are disabled) — never just
 * cosmetic text.
 */

import React from 'react';
import type { DataSourceControls } from '../../hooks/useDataSourceStatus';
import type {
  DataSourcesSnapshot,
  MarketDataCapability,
  ProviderCapabilityHealth,
  ProviderCapabilityState,
  ProviderConnectionState,
  ProviderHealth,
} from '../../types/marketData';

const CAP_LABEL: Partial<Record<MarketDataCapability, string>> = {
  quotes: 'L1',
  trades: 'T&S',
  depth: 'L2',
};

interface CellStyle {
  fg: string;
  border: string;
  bg: string;
}

const STATE_STYLE: Record<ProviderCapabilityState, CellStyle> = {
  LIVE: { fg: 'var(--color-green)', border: 'rgba(0,200,83,0.45)', bg: 'rgba(0,200,83,0.12)' },
  STALE: { fg: '#f59e0b', border: 'rgba(245,158,11,0.5)', bg: 'rgba(245,158,11,0.1)' },
  'NOT VERIFIED': { fg: 'var(--color-cyan)', border: 'rgba(56,189,248,0.4)', bg: 'rgba(56,189,248,0.08)' },
  UNAVAILABLE: { fg: 'var(--color-red)', border: 'rgba(255,59,48,0.4)', bg: 'rgba(255,59,48,0.1)' },
  ERROR: { fg: 'var(--color-red)', border: 'rgba(255,59,48,0.55)', bg: 'rgba(255,59,48,0.14)' },
};

const CONNECTION_STYLE: Record<ProviderConnectionState, CellStyle> = {
  CONNECTED: { fg: 'var(--color-green)', border: 'rgba(0,200,83,0.4)', bg: 'rgba(0,200,83,0.1)' },
  CONNECTING: { fg: 'var(--color-cyan)', border: 'rgba(56,189,248,0.4)', bg: 'rgba(56,189,248,0.08)' },
  OFFLINE: { fg: 'var(--text-muted)', border: 'var(--border-mid)', bg: 'var(--bg-subpanel)' },
  ERROR: { fg: 'var(--color-red)', border: 'rgba(255,59,48,0.5)', bg: 'rgba(255,59,48,0.12)' },
};

interface DataSourcePanelProps extends DataSourceControls {
  data: DataSourcesSnapshot;
}

export const DataSourcePanel: React.FC<DataSourcePanelProps> = ({
  data,
  setCapOverride,
  setBarsOverride,
}) => {
  const barsOptions = data.providers
    .filter((p) => declaresBars(p))
    .map((p) => p.provider);
  const barsChoice = data.overrides['historicalBars'] ?? data.overrides['streamingBars'] ?? 'AUTO';

  return (
    <div className="data-source-bar font-mono">
      <span className="ds-title">DATA SOURCES</span>

      <div className="ds-provider-rows">
        {data.providers.map((provider) => (
          <div className="ds-provider-row" key={provider.provider}>
            <span className="ds-provider-name" title={provider.errorMessage}>
              {provider.provider}
            </span>
            <span className="ds-conn" style={CONNECTION_STYLE[provider.connection]}>
              {provider.connection}
            </span>
            <CapCell cap="quotes" provider={provider} />
            <CapCell cap="trades" provider={provider} />
            <CapCell cap="depth" provider={provider} />
            <BarsCell provider={provider} />
          </div>
        ))}
      </div>

      <div className="ds-routing">
        <span className="ds-routing-label">ROUTES</span>
        <RouteSelect
          label="L1"
          value={data.overrides['quotes'] ?? 'AUTO'}
          effective={data.effective?.['quotes'] ?? undefined}
          options={data.providers.filter((p) => declaresCap(p, 'quotes')).map((p) => p.provider)}
          onChange={(choice) => setCapOverride('quotes', choice)}
        />
        <RouteSelect
          label="T&S"
          value={data.overrides['trades'] ?? 'AUTO'}
          effective={data.effective?.['trades'] ?? undefined}
          options={data.providers.filter((p) => declaresCap(p, 'trades')).map((p) => p.provider)}
          onChange={(choice) => setCapOverride('trades', choice)}
        />
        <RouteSelect
          label="L2"
          value={data.overrides['depth'] ?? 'AUTO'}
          effective={data.effective?.['depth'] ?? undefined}
          options={data.providers.filter((p) => declaresCap(p, 'depth')).map((p) => p.provider)}
          onChange={(choice) => setCapOverride('depth', choice)}
        />
        <RouteSelect
          label="BARS"
          value={barsChoice}
          effective={data.effective?.['historicalBars'] ?? data.effective?.['streamingBars'] ?? undefined}
          options={barsOptions}
          onChange={(choice) => setBarsOverride(choice)}
        />
      </div>
    </div>
  );
};

function CapCell({ cap, provider }: { cap: MarketDataCapability; provider: ProviderHealth }) {
  const health = capabilityHealth(provider, cap);
  const style = STATE_STYLE[health.state];
  return (
    <span className="ds-cap" style={style} title={capTooltip(health, cap)}>
      {health.state}
      {health.lastDataAgeMs !== null && health.state !== 'UNAVAILABLE' && (
        <span className="ds-age">{ageLabel(health.lastDataAgeMs)}</span>
      )}
    </span>
  );
}

function BarsCell({ provider }: { provider: ProviderHealth }) {
  const stream = capabilityHealth(provider, 'streamingBars');
  const hist = capabilityHealth(provider, 'historicalBars');
  // BARS = the live bar feed when the provider streams bars, else the REST backfill.
  const primary = stream.state === 'UNAVAILABLE' ? hist : stream;
  const other = stream.state === 'UNAVAILABLE' ? stream : hist;
  const style = STATE_STYLE[primary.state];
  return (
    <span
      className="ds-cap"
      style={style}
      title={`streamingBars: ${stream.state} (${stream.declared ? 'declared' : 'not declared'})\nhistoricalBars: ${hist.state}${hist.lastDataAgeMs !== null ? ` (${ageLabel(hist.lastDataAgeMs)})` : ''}`}
    >
      {primary.state}
      {other.state !== primary.state && <span className="ds-age">/ {other.state}</span>}
    </span>
  );
}

function RouteSelect({
  label,
  value,
  effective,
  options,
  onChange,
}: {
  label: string;
  value: string;
  effective?: string;
  options: string[];
  onChange: (choice: string) => void;
}) {
  return (
    <label className="ds-route">
      <span>{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value === 'AUTO' ? 'AUTO' : e.target.value)}
        title={`Route ${label} to a specific provider, or AUTO (evidence-based).`}
      >
        <option value="AUTO">{value === 'AUTO' && effective ? `AUTO → ${effective}` : 'AUTO'}</option>
        {options.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

function capabilityHealth(
  provider: ProviderHealth,
  capability: MarketDataCapability
): ProviderCapabilityHealth {
  return (
    provider.capabilities.find((h) => h.capability === capability) ?? {
      capability,
      state: 'UNAVAILABLE' as const,
      declared: false,
      supplying: false,
      lastDataAgeMs: null,
    }
  );
}

function declaresCap(provider: ProviderHealth, capability: MarketDataCapability): boolean {
  return capabilityHealth(provider, capability).declared;
}

function declaresBars(provider: ProviderHealth): boolean {
  return (
    capabilityHealth(provider, 'streamingBars').declared &&
    capabilityHealth(provider, 'historicalBars').declared
  );
}

function capTooltip(health: ProviderCapabilityHealth, capability: MarketDataCapability): string {
  const source = health.supplying ? ` · supplying (${health.lastSupplierSeen ?? '—'})` : '';
  const age =
    health.lastDataAgeMs !== null ? ` · last data ${ageLabel(health.lastDataAgeMs)} ago` : '';
  return `${CAP_LABEL[capability] ?? capability} — ${health.state} (${health.declared ? 'declared' : 'not declared'})${source}${age}.`;
}

function ageLabel(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60_000)}m`;
}