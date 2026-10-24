use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooQuote {
    pub symbol: String,
    pub bid: f64,
    pub ask: f64,
    pub bid_size: i64,
    pub ask_size: i64,
    pub last: f64,
    pub last_size: i64,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooTrade {
    pub symbol: String,
    pub price: f64,
    pub size: i64,
    pub exchange: Option<String>,
    pub condition: Option<String>,
    /// RAW OpenD `Ticker.ticker_type`, preserved verbatim for provenance/diagnostics. Present
    /// only on events that reached this struct; never synthesized or normalized away.
    pub ticker_type: Option<i64>,
    /// The CLASSIFIED kind of this event (`EXECUTION` / `NON_EXECUTION` / `UNKNOWN`).
    ///
    /// Carried explicitly so downstream consumers never have to interpret Moomoo enums, and so
    /// a print's execution status is auditable rather than implied. Only `EXECUTION` events are
    /// emitted as canonical prints in the first place, so anything reaching the tape carries
    /// `Some("EXECUTION")`; the field exists so that fact is provable at the consumer.
    pub kind: Option<String>,
    /// Raw provider trade direction (OpenD Ticker.dir), preserved verbatim — never
    /// synthesized. Semantics are per OpenD feed; the flag is only meaningful when Some.
    pub direction: Option<i64>,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooBar {
    pub symbol: String,
    pub timeframe: String,
    pub timestamp: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: i64,
    pub vwap: Option<f64>,
    pub trade_count: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooBarBootstrap {
    pub symbol: String,
    pub one_minute_bars: Vec<MoomooBar>,
    pub five_minute_bars: Vec<MoomooBar>,
    /// Daily K-line history (Kl type DAY) for real long-term DAILY-chart context.
    /// Best-effort: absent when the gateway cannot supply it (never fabricated).
    pub daily_bars: Vec<MoomooBar>,
    /// Per-timeframe request FAILURES (key "1m"/"5m"/"D"). Present only when that
    /// channel genuinely failed (timeout, ret code, parse) and delivered NO usable
    /// bars. A successful compile (primary or fallback) carries no entry — the UI
    /// must keep a failing channel ERROR and never demote it to NO DATA.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<MoomooBarError>,
    /// Explicit per-timeframe REQUEST STATUS. This is the honest distinction the manager
    /// needs: a genuine full success, a zero-data success, a GetKL-rescued primary failure
    /// (degraded), and a hard failure are all different, even when bars are returned.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub statuses: Vec<MoomooBarChannelStatus>,
}

/// Historical request outcome for one timeframe.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MoomooBarStatus {
    /// Primary RequestHistoryKL succeeded AND produced usable bars.
    Complete,
    /// Primary succeeded but the window genuinely held no usable bars.
    Empty,
    /// Primary RequestHistoryKL FAILED; a genuine GetKL fallback supplied the bars.
    Fallback,
    /// Primary failed and no usable fallback existed.
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooBarChannelStatus {
    pub timeframe: String,
    pub status: MoomooBarStatus,
    /// The ORIGINAL primary error, preserved verbatim when a fallback rescued the request
    /// (`fallback`) or when no usable fallback existed (`failed`). Never invented.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Bars actually carried by this channel after any fallback.
    pub bars: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooBarError {
    pub timeframe: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooOrderBookLevel {
    pub price: f64,
    pub size: i64,
    pub order_count: Option<i32>,
    pub exchange: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooLevel2Depth {
    pub symbol: String,
    pub bids: Vec<MoomooOrderBookLevel>,
    pub asks: Vec<MoomooOrderBookLevel>,
    pub timestamp: i64,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MoomooSnapshot {
    pub symbol: String,
    pub last_trade_price: Option<f64>,
    pub last_trade_time_ms: Option<i64>,
    pub last_quote: Option<MoomooQuote>,
    pub minute_bar: Option<MoomooBar>,
    pub daily_bar: Option<MoomooBar>,
    pub prev_daily_bar: Option<MoomooBar>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooStreamSnapshot {
    pub state: String,
    /// The LOCAL OpenD endpoint Dizer dials (always 127.0.0.1:11111).
    pub gateway_host: String,
    pub gateway_port: u16,
    /// D19 — the UPSTREAM quote gateway OpenD reports it is actually talking to
    /// (`GetGlobalState.qot_svr_ip_addr`), or `None` when OpenD has not reported one.
    ///
    /// Deliberately distinct from `gateway_host`/`gateway_port`, which describe the local hop.
    /// Conflating the two is what previously made "one rotating endpoint is unhealthy"
    /// indistinguishable from "OpenD is down". The upstream PORT is not reported by OpenD and is
    /// therefore absent rather than guessed.
    #[serde(default)]
    pub qot_svr_ip: Option<String>,
    /// D19 — how many times the upstream quote gateway endpoint has rotated this process.
    /// Zero on a healthy single-endpoint session; a rising value is the signal that OpenD is
    /// switching quote gateways underneath us.
    #[serde(default)]
    pub gateway_changes: u64,
    /// D19 — the live MTAP session generation. A failure recorded against an older generation
    /// describes a socket that no longer exists and must not fault the current session.
    #[serde(default)]
    pub session_generation: u64,
    pub entitlement_feed: String,
    pub quote_right: String,
    pub order_book_capable: bool,
    pub subscribed_symbols: Vec<String>,
    pub connected_at_ms: Option<i64>,
    pub last_activity_ms: Option<i64>,
    pub error_message: Option<String>,
    pub warning_message: Option<String>,
    pub session_phase: Option<String>,
    pub stale_after_ms: i64,
    /// OpenD gateway lifecycle: `OPEN D OFFLINE` | `STARTING OPEN D` |
    /// `WAITING FOR LOGIN` | `CONNECTED`. Kept in the backend (below React).
    pub opend_state: String,
    /// Resolved OpenD.exe path (only ever a file location, never a credential).
    pub opend_path: Option<String>,
    /// Human-readable detail for the current `opend_state` (e.g. why login is pending).
    pub opend_detail: Option<String>,
    /// Market-push frames decoded cleanly / discarded by a decoder.
    ///
    /// Surfaced so that "the market is quiet" and "we are throwing frames away" are
    /// distinguishable. `decode_failed_frames > 0` is always a defect, never a normal
    /// condition — a failed decode drops every symbol the frame carried.
    #[serde(default)]
    pub decode_ok_frames: u64,
    #[serde(default)]
    pub decode_failed_frames: u64,
    /// Raw order-book pushes seen / how many arrived crossed (best bid >= best ask).
    ///
    /// A crossed book is a real transient market state, not a decode fault, so it is
    /// reported as a rate. `l2_crossed_pushes > 0` means some books must not be shown as
    /// a tradable bid/ask pair — not that the feed is broken.
    #[serde(default)]
    pub l2_pushes: u64,
    #[serde(default)]
    pub l2_crossed_pushes: u64,
}

/// Minimal OpenD gateway status for the config/status commands. Carries the lifecycle
/// state, the resolved executable path, and the current detail — no credentials.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoomooOpenDStatus {
    pub state: String,
    pub path: Option<String>,
    pub detail: Option<String>,
}