/**
 * Paper Party — Data Sources Control (interface cleanup pass)
 *
 * The DATA overlay's body. Normal view is deliberately QUIET and short:
 *
 *   PROVIDERS
 *     Moomoo/OpenD  ● CONNECTED  [RETRY]  ▸ ADVANCED
 *     Webull        ● CONNECTED  [RETRY]  ▸ ADVANCED
 *     Alpaca        ● OFFLINE    [RETRY]  ▸ ADVANCED
 *   ROUTES
 *     L1 [AUTO → Moomoo/OpenD ▾]  L2 [AUTO ▾]  T&S [AUTO ▾]  BARS [AUTO ▾]
 *
 * The per-capability matrix (L1 / T&S / L2 / BARS × state × age) that used to occupy
 * permanent horizontal space now lives under each provider's ADVANCED disclosure. That is
 * diagnosis, not trading — it belongs one click away, not on screen during the session.
 *
 * Honesty contract (UNCHANGED): a capability cell is only ever LIVE/STALE when ACTUAL data
 * recently flowed from that provider; connected-but-unproven shows NOT VERIFIED; undeclared
 * or routed-off caps show UNAVAILABLE. Manual route selects pin a capability to one provider
 * and genuinely re-route subscriptions (unsupported choices are disabled) — never just
 * cosmetic text. No provider, routing or normalization behaviour is touched by this pass.
 */

import React, { useState } from 'react';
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
  // Provider is UP; this capability simply is not served in the current market session.
  // Deliberately distinct from ERROR so a polite session decline never looks like a fault.
  'NOT ELIGIBLE THIS SESSION': { fg: 'var(--color-cyan)', border: 'rgba(56,189,248,0.35)', bg: 'rgba(56,189,248,0.07)' },
  ERROR: { fg: 'var(--color-red)', border: 'rgba(255,59,48,0.55)', bg: 'rgba(255,59,48,0.14)' },
};

const CONNECTION_STYLE: Record<ProviderConnectionState, CellStyle> = {
  CONNECTED: { fg: 'var(--color-green)', border: 'rgba(0,200,83,0.4)', bg: 'rgba(0,200,83,0.1)' },
  CONNECTING: { fg: 'var(--color-cyan)', border: 'rgba(56,189,248,0.4)', bg: 'rgba(56,189,248,0.08)' },
  OFFLINE: { fg: 'var(--text-muted)', border: 'var(--border-mid)', bg: 'var(--bg-subpanel)' },
  ERROR: { fg: 'var(--color-red)', border: 'rgba(255,59,48,0.5)', bg: 'rgba(255,59,48,0.12)' },
  RECONNECTING: { fg: 'var(--color-cyan)', border: 'rgba(56,189,248,0.5)', bg: 'rgba(56,189,248,0.12)' },
  STALE: { fg: '#f59e0b', border: 'rgba(245,158,11,0.5)', bg: 'rgba(245,158,11,0.1)' },
};

/** Chip for backend-owned lifecycle states (e.g. Moomoo OpenD) next to the provider name. */
function OpdChip({ label }: { label: string }) {
  // Labels arrive in either form ('OPEN D OFFLINE' from the backend or the underscore
  // enum) — normalize before comparing, display the raw text.
  const key = label.replace(/ /g, '_');
  const style: CellStyle =
    key === 'STARTING_OPEN_D'
      ? { fg: 'var(--color-cyan)', border: 'rgba(56,189,248,0.45)', bg: 'rgba(56,189,248,0.1)' }
      : key === 'WAITING_FOR_LOGIN' || key === 'OPEN_D_RETRYING'
        ? { fg: '#f59e0b', border: 'rgba(245,158,11,0.5)', bg: 'rgba(245,158,11,0.12)' }
        : { fg: 'var(--color-red)', border: 'rgba(255,59,48,0.45)', bg: 'rgba(255,59,48,0.1)' };
  return (
    <span className="ds-opd-chip font-mono" style={style} title={label}>
      {label}
    </span>
  );
}

interface DataSourcePanelProps extends DataSourceControls {
  data: DataSourcesSnapshot;
}

export const DataSourcePanel: React.FC<DataSourcePanelProps> = ({
  data,
  setCapOverride,
  setBarsOverride,
  recoverAll,
  recoverProvider,
  recoveringAll,
  recoveringProviders,
}) => {
  const barsOptions = barsProviderOptions(data.providers);
  const barsChoice = data.overrides['historicalBars'] ?? data.overrides['streamingBars'] ?? 'AUTO';
  // Per-provider ADVANCED disclosure. Collapsed by default: healthy routing is the norm.
  const [advanced, setAdvanced] = useState<Record<string, boolean>>({});

  const toggleAdvanced = (provider: string) =>
    setAdvanced((current) => ({ ...current, [provider]: !current[provider] }));

  return (
    <div className="data-source-bar font-mono">
      {data.networkOffline && <span className="ds-network-badge">NETWORK OFFLINE</span>}
      <button
        className="ds-reconnect-all"
        onClick={() => void recoverAll()}
        disabled={recoveringAll || recoveringProviders.length > 0}
        title="Reconnect every data provider (Moomoo/OpenD, Alpaca, Webull), restore subscriptions and re-seed charts. Safe to press any time — single-flight, never touches execution."
      >
        {recoveringAll ? 'RECONNECTING…' : 'RECONNECT ALL DATA'}
      </button>

      <div className="ds-section-label">PROVIDERS</div>
      <div className="ds-provider-rows">
        {data.providers.map((provider) => {
          const recovering = recoveringProviders.includes(provider.provider);
          const expanded = advanced[provider.provider] === true;
          const connStyle = CONNECTION_STYLE[provider.connection];
          return (
            <div className="ds-provider" key={provider.provider}>
              <div className="ds-provider-row">
                <span className="ds-provider-name" title={provider.errorMessage}>
                  {provider.provider}
                </span>
                {provider.statusLabel && <OpdChip label={provider.statusLabel} />}
                <span className="ds-conn" style={connStyle} title={`Connection: ${provider.connection}`}>
                  <span
                    className="ds-conn-dot"
                    style={{ backgroundColor: connStyle.fg }}
                    aria-hidden="true"
                  />
                  {provider.connection}
                </span>
                <button
                  className="ds-retry"
                  onClick={() => void recoverProvider(provider.provider)}
                  disabled={recovering}
                  title={`Retry ${provider.provider} now — bypasses any remaining automatic backoff (single-flight).`}
                >
                  {recovering ? '…' : '[RETRY]'}
                </button>
                <button
                  className={`ds-advanced-toggle${expanded ? ' open' : ''}`}
                  onClick={() => toggleAdvanced(provider.provider)}
                  aria-expanded={expanded}
                  title="Show per-capability health (L1 / T&S / L2 / BARS) for this provider."
                >
                  {expanded ? '▾' : '▸'} ADVANCED
                </button>
              </div>

              {/* Errors are abnormal and surface immediately, even collapsed. */}
              {provider.errorMessage && !expanded ? (
                <div className="ds-provider-error" title={provider.errorMessage}>
                  {provider.errorMessage}
                </div>
              ) : null}

              {expanded ? (
                <div className="ds-provider-detail">
                  <ProviderCapabilityCells provider={provider} />
                  {provider.errorMessage ? (
                    <div className="ds-provider-error">{provider.errorMessage}</div>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="ds-section-label">ROUTES</div>
      <div className="ds-routing">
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

/**
 * The per-capability health cells for ONE provider: L1 · T&S · L2 · BARS.
 *
 * Exported so the honesty contract (LIVE only from real recent data, an honest age, never
 * green merely because a provider is connected) stays directly unit-testable even though
 * the overlay shows these under ADVANCED rather than permanently.
 */
export const ProviderCapabilityCells: React.FC<{ provider: ProviderHealth }> = ({ provider }) => (
  <>
    <CapCell cap="quotes" provider={provider} />
    <CapCell cap="trades" provider={provider} />
    <CapCell cap="depth" provider={provider} />
    <BarsCell provider={provider} />
  </>
);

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

/**
 * A provider is a Bars candidate when it declares EITHER historical 1m bars OR live 1m
 * streaming (Webull declares only historical bars and is a perfectly usable history
 * source). The BARS dropdown sorts its options display-only (AUTO tie-breaks keep the
 * unchanged registration order), so the expected choices read in preference order.
 */
export function declaresBars(provider: ProviderHealth): boolean {
  return (
    capabilityHealth(provider, 'streamingBars').declared ||
    capabilityHealth(provider, 'historicalBars').declared
  );
}

/** Display-only preference order for the BARS route options (Moomoo, Webull, Alpaca). */
const BARS_DISPLAY_ORDER = ['Moomoo/OpenD', 'Webull', 'Alpaca'];

export function barsProviderOptions(providers: readonly ProviderHealth[]): string[] {
  const order = new Map(BARS_DISPLAY_ORDER.map((name, index) => [name, index]));
  return providers
    .filter((p) => declaresBars(p))
    .sort((a, b) => {
      const ai = order.get(a.provider) ?? Number.MAX_SAFE_INTEGER;
      const bi = order.get(b.provider) ?? Number.MAX_SAFE_INTEGER;
      return ai - bi;
    })
    .map((p) => p.provider);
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