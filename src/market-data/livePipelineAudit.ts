/**
 * Pipeline-stage age diagnostics — candle update pipeline audit.
 * OFF by default. Records ages: provider event -> subscription -> store -> chart.
 * Does NOT write to trade/quote store; only metric samples.
 */
export interface PipelineAuditSnapshot {
  enabled: boolean;
  providerEventMs: number | null;
  subscriptionMs: number | null;
  storeUpdateMs: number | null;
  lastCandleClose: number | null;
  lastCandleTs: number | null;
  lastQuoteAgeMs: number | null;
  lastTradeAgeMs: number | null;
  chartUpdateMs: number | null;
}
let s: PipelineAuditSnapshot = { enabled:false,providerEventMs:null,subscriptionMs:null,storeUpdateMs:null,lastCandleClose:null,lastCandleTs:null,lastQuoteAgeMs:null,lastTradeAgeMs:null,chartUpdateMs:null };
export const auditEnabled = () => s.enabled;
export const setAuditEnabled = (v:boolean) => { s.enabled = v; if (!v) s = {enabled:false,providerEventMs:null,subscriptionMs:null,storeUpdateMs:null,lastCandleClose:null,lastCandleTs:null,lastQuoteAgeMs:null,lastTradeAgeMs:null,chartUpdateMs:null}; };
export const recordPipelineAudit = (stage:'provider'|'subscription'|'store'|'chart', nowMs:number, candleClose?:number, candleTs?:number) => { if (!s.enabled) return; if (stage==='provider') s.providerEventMs = nowMs; else if (stage==='subscription') s.subscriptionMs = nowMs; else if (stage==='store') { s.storeUpdateMs = nowMs; if (candleClose!=null) s.lastCandleClose = candleClose; if (candleTs!=null) s.lastCandleTs = candleTs; } else if (stage==='chart') s.chartUpdateMs = nowMs; };
export const auditSnapshot = () => ({...s});
