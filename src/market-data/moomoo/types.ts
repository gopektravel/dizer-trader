/**
 * Paper Party — Moomoo (OpenD) Backend Wire Types
 *
 * Mirrors what the Rust backend serializes (camelCase) over the local
 * **Moomoo OpenD gateway**. Key honesty rules (same as Alpaca in M3):
 *
 *  - Credentials NEVER appear here or anywhere in the frontend. OpenD holds the
 *    authenticated session; the Rust backend talks to the local gateway
 *    (`127.0.0.1:11111`, OpenD default) using its own documented wire contract.
 *  - Level 2 depth is only ever what OpenD actually pushed. No fabrication, no
 *    "delayed depth", no silent substitution.
 *  - Entitlement, quote rights, Order Book capability, and LIVE vs DELAYED are
 *    self-reported by the backend/OpenD session — never assumed from the plan.
 */

export type MoomooStreamState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'ERROR';

/**
 * OpenD gateway lifecycle (kept in the Rust backend, surfaced through the snapshot):
 *  - OPEN_D_OFFLINE: gateway port down and not launching (or launch failed)
 *  - STARTING_OPEN_D: launching OpenD.exe, waiting for the API port
 *  - OPEN_D_RETRYING: gateway port was DOWN and the backend is auto-relaunching it with
 *    bounded exponential backoff + jitter (M7 self-healing)
 *  - WAITING_FOR_LOGIN: gateway up / being started but the OpenD interactive login has
 *    not completed → the honest `MOOMOO — LOGIN REQUIRED` state
 *  - CONNECTED: gateway reachable and its quote session is logged in
 */
export type MoomooOpenDState =
  | 'OPEN_D_OFFLINE'
  | 'STARTING_OPEN_D'
  | 'OPEN_D_RETRYING'
  | 'WAITING_FOR_LOGIN'
  | 'CONNECTED';

/**
 * Normalize ANY backend-reported OpenD lifecycle label into the stable enum form. The
 * Rust backend emits the human-facing labels with spaces ("OPEN D OFFLINE",
 * "WAITING FOR LOGIN", "OPEN D RETRYING"); tests and fixtures use the underscore form.
 * This maps both onto one canonical enum so logic never patterns on raw strings.
 */
export function normalizeOpdState(raw: string | null | undefined): MoomooOpenDState {
  const key = (raw ?? '').trim().replace(/ /g, '_');
  switch (key) {
    case 'STARTING_OPEN_D':
      return 'STARTING_OPEN_D';
    case 'WAITING_FOR_LOGIN':
      return 'WAITING_FOR_LOGIN';
    case 'OPEN_D_RETRYING':
      return 'OPEN_D_RETRYING';
    case 'CONNECTED':
      return 'CONNECTED';
    case 'OPEN_D_OFFLINE':
    default:
      // Unknown/empty reports fail safe to OFFLINE (never implied CONNECTED).
      return 'OPEN_D_OFFLINE';
  }
}

/** Chip-friendly labels (spaces) for each canonical OpenD lifecycle state. */
export const OPD_PRETTY_LABELS: Record<MoomooOpenDState, string> = {
  OPEN_D_OFFLINE: 'OPEN D OFFLINE',
  STARTING_OPEN_D: 'STARTING OPEN D',
  OPEN_D_RETRYING: 'OPEN D RETRYING',
  WAITING_FOR_LOGIN: 'WAITING FOR LOGIN',
  CONNECTED: 'CONNECTED',
};

export type MoomooQuoteRight = 'LV1' | 'LV2' | 'LV3' | 'NONE';

/** Session phase for US equities (Eastern time) reported by OpenD. */
export type MoomooSessionPhase = 'CLOSED' | 'PRE_MARKET' | 'REGULAR' | 'AFTER_HOURS';

export interface MoomooStreamSnapshot {
  state: MoomooStreamState;
  /** The LOCAL OpenD endpoint Dizer dials (always 127.0.0.1:11111). */
  gatewayHost: string;
  gatewayPort: number;
  /**
   * D19 — the UPSTREAM quote gateway OpenD reports it is actually talking to
   * (`GetGlobalState.qot_svr_ip_addr`), or `null` when OpenD has not reported one.
   *
   * Deliberately distinct from `gatewayHost`/`gatewayPort`, which describe the local hop.
   * Conflating the two is what previously made "one rotating upstream endpoint is unhealthy"
   * indistinguishable from "OpenD is down". The upstream port is not reported by OpenD and is
   * therefore absent rather than guessed.
   */
  qotSvrIp?: string | null;
  /** D19 — upstream quote gateway rotations observed this process. 0 on a stable session. */
  gatewayChanges?: number;
  /** D19 — live MTAP session generation; failures from an older one are stale by construction. */
  sessionGeneration?: number;
  entitlementFeed: 'REALTIME' | 'DELAYED' | 'NONE';
  quoteRight: MoomooQuoteRight;
  orderBookCapable: boolean;
  subscribedSymbols: string[];
  connectedAtMs: number | null;
  lastActivityMs: number | null;
  errorMessage: string | null;
  warningMessage: string | null;
  sessionPhase: MoomooSessionPhase | null;
  staleAfterMs: number;
  /** OpenD gateway lifecycle ('OPEN D OFFLINE' … 'CONNECTED'). */
  opendState: MoomooOpenDState;
  /** Resolved OpenD.exe path — a file location only, never a credential. */
  opendPath: string | null;
  /** Human-readable detail for the current opendState. */
  opendDetail: string | null;
}

/** Top-of-book quote (Level 1) normalized to shares by the backend. */
export interface MoomooQuote {
  symbol: string;
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  last: number;
  lastSize: number;
  timestampMs: number;
}

/** A single print (Time & Sales / tick). */
export interface MoomooTrade {
  symbol: string;
  price: number;
  size: number;
  exchange?: string;
  condition?: string;
  /**
   * RAW OpenD `Ticker.ticker_type`, preserved verbatim for provenance. Never normalized away,
   * so the originating protocol enum of any tape entry is always auditable.
   */
  tickerType?: number;
  /**
   * The CLASSIFIED kind of this event: `EXECUTION` | `NON_EXECUTION` | `UNKNOWN`.
   *
   * Only `EXECUTION` events are emitted by the backend in the first place, so a trade reaching
   * this interface carries `EXECUTION`. It is carried explicitly so downstream never has to
   * interpret Moomoo's `ticker_type` enum, AND so a consumer can defensively verify it.
   */
  kind?: string;
  /** Raw provider trade direction (OpenD Ticker.dir), preserved verbatim — never synthesized. */
  direction?: number;
  timestampMs: number;
}

/** Candlestick bar mirroring CandleBar. */
export interface MoomooBar {
  symbol: string;
  timeframe: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  vwap: number | null;
  tradeCount: number | null;
}

export interface MoomooBarBootstrap {
  symbol: string;
  oneMinuteBars: MoomooBar[];
  fiveMinuteBars: MoomooBar[];
  dailyBars: MoomooBar[];
  /**
   * Per-timeframe request failures (timeframe '1m' | '5m' | 'D'). Present only when
   * that channel FAILED (timeout/ret/parse) and delivered no usable bars — a channel
   * that succeeded, or that a GetKL fallback rescued, has no entry. Never translate a
   * failing channel into NO DATA: surfaces as ERROR instead.
   */
  errors?: MoomooBarError[];
  /**
   * Explicit per-timeframe REQUEST STATUS (D3). Distinguishes a full success, a zero-data
   * success, a GetKL-rescued primary FAILURE (degraded), and a hard failure — even when
   * bars are returned. The original primary error is preserved on `detail` for degraded
   * channels so a rescued request is never presented as ordinary success.
   */
  statuses?: MoomooBarChannelStatus[];
}

export interface MoomooBarError {
  timeframe: string;
  detail: string;
}

/** Mirrors the Rust `MoomooBarStatus` (lowercase). */
export type MoomooBarStatus = 'complete' | 'empty' | 'fallback' | 'failed';

export interface MoomooBarChannelStatus {
  timeframe: string;
  status: MoomooBarStatus;
  detail?: string;
  bars: number;
}

/**
 * Level 2 depth snapshot as pushed by OpenD (ORDER_BOOK).
 * size is already normalized to shares; orderCount is the number of individual
 * orders resting at that level when/if the feed supplies it — never synthesized.
 */
export interface MoomooOrderBookLevel {
  price: number;
  size: number;
  orderCount?: number;
  exchange?: string;
}

export interface MoomooLevel2Depth {
  symbol: string;
  bids: MoomooOrderBookLevel[];
  asks: MoomooOrderBookLevel[];
  timestamp: number;
  /** Informational: provider that produced this depth snapshot ('Moomoo/OpenD'). */
  source: string;
}

export interface MoomooSnapshot {
  symbol: string;
  lastTradePrice: number | null;
  lastTradeTimeMs: number | null;
  lastQuote: MoomooQuote | null;
  minuteBar: MoomooBar | null;
  dailyBar: MoomooBar | null;
  prevDailyBar: MoomooBar | null;
}
