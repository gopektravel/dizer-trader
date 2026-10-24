/**
 * T&S pipeline aggregated counters — OFF by default, bounded, no per-trade spam.
 *
 * SEMANTICS (wired in `MarketDataSubscriptionManager.handleTrade`, rendered-count in
 * `TimeAndSalesPanel`):
 *  - `incoming`: every print that reached the manager, whatever its origin or feed.
 *  - `accepted`: prints that entered the CANONICAL per-symbol buffer (the T&S tape).
 *  - `rejected`: prints that did NOT enter the canonical buffer — feed-gate refusals
 *    (including single-exchange prints diverted to the monitoring surface) and drops
 *    from a provider that is not the routed trades supplier. `incoming` therefore
 *    equals `accepted + rejected` exactly.
 *  - `rendered`: rows the T&S panel painted most recently.
 */
export interface TsAuditSnapshot {
  enabled: boolean;
  incoming: number;
  accepted: number;
  rejected: number;
  rendered: number;
  subActive: boolean;
  ticker: string | null;
  lastTradeTsMs: number | null;
  feedAgeMs: number | null;
}
let s: TsAuditSnapshot = { enabled:false,incoming:0,accepted:0,rejected:0,rendered:0,subActive:false,ticker:null,lastTradeTsMs:null,feedAgeMs:null };
export const tsAuditEnabled = () => s.enabled;
export const setTsAuditEnabled = (v:boolean) => { s.enabled = v; if (!v) s = {enabled:false,incoming:0,accepted:0,rejected:0,rendered:0,subActive:false,ticker:null,lastTradeTsMs:null,feedAgeMs:null}; };
export const recordTsIncoming = () => { if (s.enabled) s.incoming += 1; };
export const recordTsAccepted = () => { if (s.enabled) s.accepted += 1; };
export const recordTsRejected = () => { if (s.enabled) s.rejected += 1; };
export const recordTsRendered = (n:number) => { if (s.enabled) s.rendered = n; };
export const recordTsStatus = (subActive:boolean, ticker?:string, lastMs?:number, nowMs?:number) => { if (!s.enabled) return; s.subActive = subActive; if (ticker) s.ticker = ticker; if (lastMs) s.lastTradeTsMs = lastMs; if (nowMs && lastMs) s.feedAgeMs = Math.max(0, nowMs - lastMs); };
export const tsAuditSnapshot = () => ({...s});
