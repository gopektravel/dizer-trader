/**
 * Paper Party — Market Data Provider Registry
 *
 * Coordinates **independent, interchangeable** market-data providers that are
 * connected/disconnected in isolation and fail independently. This is the
 * informational-advertising layer only: it NEVER synthesizes, invents, or
 * silently substitutions data. A provider that is connected but honestly
 * cannot deliver Level 2 depth reports DELAYED/UNAVAILABLE depth — never a
 * fake book.
 *
 * The active-provider resolution follows the M4 contract:
 *   REALTIME primary (Moomoo)  →  DELAYED backup  →  any connected provider
 * and each provider keeps its OWN independent status in `composite`.
 *
 * M4C: capability-based ROUTING. `getPreferredProvider(capability)` resolves the
 * highest-preference CONNECTED provider that DECLARES the capability (M4C expectations:
 * depth → Moomoo only; trades → Moomoo → Alpaca; quotes/bars → Moomoo → Alpaca → Webull).
 * Registration order IS the preference order (register Moomoo first, then Alpaca,
 * then Webull). A provider that fails to connect is filtered out and never disrupts
 * the others (isolated fall-over), so failure is honest and degradation is graceful.
 */

import { MarketDataProvider, CapabilityRouter } from './MarketDataProvider';
import {
  CompositeMarketDataStatus,
  MarketDataCapability,
  MarketDataProviderStatus,
} from '../types/marketData';

export class MarketDataProviderRegistry implements CapabilityRouter {
  private readonly providers = new Map<string, MarketDataProvider>();

  /** Registers a provider under its `name`. Idempotent (last-write-wins). */
  register(provider: MarketDataProvider): void {
    this.providers.set(provider.name, provider);
  }

  /** Removes a provider by name. Returns true if it was present. */
  unregister(name: string): boolean {
    return this.providers.delete(name);
  }

  get(name: string): MarketDataProvider | undefined {
    return this.providers.get(name);
  }

  getProviders(): MarketDataProvider[] {
    return Array.from(this.providers.values());
  }

  /**
   * Connects every registered provider **independently**; a provider that fails
   * never takes another one down (isolated fail-over). Returns per-provider outcomes.
   * The `connected` flag is the provider's self-reported status after connecting, so
   * a provider that swallows its own connect error is reported honestly as DISCONNECTED.
   */
  async connectAll(): Promise<
    { name: string; connected: boolean; errorMessage?: string }[]
  > {
    const results: { name: string; connected: boolean; errorMessage?: string }[] = [];
    const pending = this.getProviders().map(async (provider) => {
      try {
        await provider.connect();
        const status = provider.getStatus();
        if (status.connected) {
          results.push({ name: provider.name, connected: true });
        } else {
          results.push({
            name: provider.name,
            connected: false,
            errorMessage: status.errorMessage,
          });
        }
      } catch (error) {
        results.push({
          name: provider.name,
          connected: false,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    });
    await Promise.allSettled(pending);
    return results;
  }

  /**
   * Providers that declare a capability AND are connected, in registration
   * (preference) order. Never returns a failing or capability-less provider.
   */
  getCapabilitiesFor(capability: MarketDataCapability): MarketDataProvider[] {
    return this.getProviders().filter((p) => {
      if (!p.getStatus().connected) return false;
      return p.getCapabilities()[capability];
    });
  }

  /**
   * Preferred supplier for a capability (M4C capability-based routing): the first
   * connected provider that declares it. Preference = registration order. Returns
   * null when no connected provider can supply the capability (never a fallback to a
   * provider that cannot honestly deliver it).
   */
  getPreferredProvider(capability: MarketDataCapability): MarketDataProvider | null {
    return this.getCapabilitiesFor(capability)[0] ?? null;
  }

  /** Disconnects every provider independently (isolated; never throws whole-batch). */
  async disconnectAll(): Promise<void> {
    await Promise.allSettled(this.getProviders().map((p) => p.disconnect()));
  }

  /**
   * Best connected provider per M4 active-resolution:
   *   REALTIME primary > DELAYED > any connected backup.
   * Never returns a provider that is not actually connected; never fabricates depth.
   */
  getActiveProvider(): MarketDataProvider | null {
    const connected = this.getProviders().filter((p) => p.getStatus().connected);
    if (connected.length === 0) return null;

    // 1) REALTIME primary wins.
    const realtimePrimary = connected.find(
      (p) => p.getStatus().dataQuality === 'REALTIME' && p.getStatus().role === 'PRIMARY_L2'
    );
    if (realtimePrimary) return realtimePrimary;

    // 2) Any REALTIME-capable provider.
    const realtime = connected.find((p) => p.getStatus().dataQuality === 'REALTIME');
    if (realtime) return realtime;

    // 3) DELAYED.
    const delayed = connected.find((p) => p.getStatus().dataQuality === 'DELAYED');
    if (delayed) return delayed;

    // 4) Any connected backup (never synthesizes).
    return connected[0];
  }

  /** Composed view over every registered provider (never collapsed into one). */
  getCompositeStatus(): CompositeMarketDataStatus {
    const providers: MarketDataProviderStatus[] = this.getProviders().map((p) =>
      p.getStatus()
    );
    const active = this.getActiveProvider();
    const best: 'REALTIME' | 'DELAYED' | 'UNAVAILABLE' = providers.find(
      (s) => s.connected && s.dataQuality === 'REALTIME'
    )
      ? 'REALTIME'
      : providers.find((s) => s.connected && s.dataQuality === 'DELAYED')
        ? 'DELAYED'
        : 'UNAVAILABLE';

    return {
      activeProvider: active ? active.name : null,
      providers,
      bestDataQuality: best,
    };
  }
}
