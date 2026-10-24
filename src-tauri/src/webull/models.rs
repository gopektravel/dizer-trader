// Paper Party — Webull Market Data: wire schemas, normalized app models, time helpers.
//
// Webull encodes every numeric field as a string (prices, sizes, volumes). This layer
// parses those strings exactly once and hands the frontend strongly-typed numbers, so no
// consumer ever has to guess whether "130" means lots or shares. Webull reports sizes in
// shares already, so no lot normalization is applied.
//
// All timestamps are normalized to UTC epoch milliseconds. The HTTP snapshot uses integer
// epoch ms directly; streaming protobuf timestamps are ISO-8601 strings.

use serde::{Deserialize, Serialize};

pub use crate::alpaca::models::{SessionPhase, STALE_AFTER_MS};

/// Webull bars are reported with a bare numeric UTC offset (`+0000`), which is not RFC-3339.
const WEBULL_BAR_TIME_FORMAT: &str = "%Y-%m-%dT%H:%M:%S%.f%z";

/// Parses a Webull ISO-8601 timestamp with either a `Z` suffix or a `+0000` offset.
pub fn parse_webull_time_ms(input: &str) -> Option<i64> {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(input) {
        return Some(dt.timestamp_millis());
    }
    chrono::DateTime::parse_from_str(input, WEBULL_BAR_TIME_FORMAT)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn parse_f64(input: &str) -> Option<f64> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    trimmed.parse::<f64>().ok()
}

pub fn parse_u64(input: &str) -> Option<u64> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = trimmed.parse::<u64>() {
        return Some(value);
    }
    trimmed.parse::<f64>().ok().map(|value| value.max(0.0) as u64)
}

fn opt_f64(value: &Option<String>) -> Option<f64> {
    value.as_deref().and_then(parse_f64)
}

// ---------------------------------------------------------------------------
// Wire models (raw Webull JSON payloads)
// ---------------------------------------------------------------------------

/// `GET /market-data/stocks/snapshots/list` returns a JSON array of these.
#[derive(Debug, Clone, Deserialize)]
pub struct RawSnapshot {
    #[serde(default)]
    pub symbol: String,
    #[serde(default)]
    pub price: Option<String>,
    #[serde(default)]
    pub open: Option<String>,
    #[serde(default)]
    pub high: Option<String>,
    #[serde(default)]
    pub low: Option<String>,
    #[serde(default)]
    pub pre_close: Option<String>,
    #[serde(default)]
    pub volume: Option<String>,
    #[serde(default)]
    pub change: Option<String>,
    #[serde(default)]
    pub change_ratio: Option<String>,
    #[serde(default)]
    pub bid: Option<String>,
    #[serde(default)]
    pub bid_size: Option<String>,
    #[serde(default)]
    pub ask: Option<String>,
    #[serde(default)]
    pub ask_size: Option<String>,
    #[serde(default)]
    pub last_trade_time: Option<i64>,
    #[serde(default)]
    pub quote_time: Option<i64>,
}

/// Each symbol group from `POST /market-data/stocks/bars/list` contains these.
#[derive(Debug, Clone, Deserialize)]
pub struct RawBar {
    #[serde(default)]
    pub symbol: String,
    pub time: String,
    pub open: String,
    pub close: String,
    pub high: String,
    pub low: String,
    pub volume: String,
}

// ---------------------------------------------------------------------------
// App-level models (serialized to the frontend with camelCase keys)
// ---------------------------------------------------------------------------

/// Top-of-book quote. `last`/`last_size` are filled from the most recent trade when known
/// (Webull's `quote` topic carries only the book), otherwise they are 0 — never invented.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppQuote {
    pub symbol: String,
    pub bid: f64,
    pub ask: f64,
    pub bid_size: u64,
    pub ask_size: u64,
    pub last: f64,
    pub last_size: u64,
    pub exchange: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppTrade {
    pub symbol: String,
    pub trade_id: i64,
    pub price: f64,
    pub size: u64,
    pub exchange: String,
    pub condition: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppBar {
    pub symbol: String,
    /// "1m" | "5m"
    pub timeframe: String,
    pub timestamp: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: u64,
    pub vwap: Option<f64>,
    pub trade_count: Option<u64>,
}

impl RawBar {
    pub fn to_app(&self, timeframe: &str) -> Option<AppBar> {
        Some(AppBar {
            symbol: self.symbol.clone(),
            timeframe: timeframe.to_string(),
            timestamp: parse_webull_time_ms(&self.time)?,
            open: parse_f64(&self.open)?,
            high: parse_f64(&self.high)?,
            low: parse_f64(&self.low)?,
            close: parse_f64(&self.close)?,
            volume: parse_u64(&self.volume).unwrap_or(0),
            vwap: None,
            trade_count: None,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BarBootstrap {
    pub symbol: String,
    pub one_minute_bars: Vec<AppBar>,
    pub five_minute_bars: Vec<AppBar>,
    /// Daily bars (timespan D1) for the long-term DAILY chart. Best-effort: empty when the
    /// endpoint/entitlement cannot supply them — never fabricated.
    pub daily_bars: Vec<AppBar>,
}

/// Deterministically aggregates 1-minute bars into 5-minute bars (UTC-aligned buckets).
/// Deriving 5m from the same 1m payload keeps both series mutually consistent and avoids a
/// second vendor request that could disagree with the first.
pub fn five_minute_bars_from_one_minute(bars: &[AppBar]) -> Vec<AppBar> {
    const BUCKET_MS: i64 = 5 * 60 * 1000;
    let mut buckets: std::collections::BTreeMap<i64, AppBar> = std::collections::BTreeMap::new();
    for bar in bars {
        let bucket = bar.timestamp.div_euclid(BUCKET_MS) * BUCKET_MS;
        buckets
            .entry(bucket)
            .and_modify(|agg| {
                agg.high = agg.high.max(bar.high);
                agg.low = agg.low.min(bar.low);
                agg.close = bar.close;
                agg.volume = agg.volume.saturating_add(bar.volume);
            })
            .or_insert_with(|| AppBar {
                symbol: bar.symbol.clone(),
                timeframe: "5m".to_string(),
                timestamp: bucket,
                open: bar.open,
                high: bar.high,
                low: bar.low,
                close: bar.close,
                volume: bar.volume,
                vwap: None,
                trade_count: None,
            });
    }
    buckets.into_values().collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
    pub symbol: String,
    pub last_trade_price: Option<f64>,
    pub last_trade_time_ms: Option<i64>,
    pub last_quote: Option<AppQuote>,
    pub open: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub previous_close: Option<f64>,
    pub volume: Option<u64>,
    pub change: Option<f64>,
    pub change_ratio: Option<f64>,
}

impl RawSnapshot {
    pub fn to_app(&self) -> AppSnapshot {
        let last = opt_f64(&self.price);
        let quote = {
            let bid = opt_f64(&self.bid);
            let ask = opt_f64(&self.ask);
            if bid.is_some() || ask.is_some() {
                Some(AppQuote {
                    symbol: self.symbol.clone(),
                    bid: bid.unwrap_or(0.0),
                    ask: ask.unwrap_or(0.0),
                    bid_size: self.bid_size.as_deref().and_then(parse_u64).unwrap_or(0),
                    ask_size: self.ask_size.as_deref().and_then(parse_u64).unwrap_or(0),
                    last: last.unwrap_or(0.0),
                    last_size: 0,
                    exchange: "WEBULL".to_string(),
                    timestamp_ms: self.quote_time.or(self.last_trade_time).unwrap_or(0),
                })
            } else {
                None
            }
        };
        AppSnapshot {
            symbol: self.symbol.clone(),
            last_trade_price: last,
            last_trade_time_ms: self.last_trade_time,
            last_quote: quote,
            open: opt_f64(&self.open),
            high: opt_f64(&self.high),
            low: opt_f64(&self.low),
            previous_close: opt_f64(&self.pre_close),
            volume: self.volume.as_deref().and_then(parse_u64),
            change: opt_f64(&self.change),
            change_ratio: opt_f64(&self.change_ratio),
        }
    }
}

// ---------------------------------------------------------------------------
// Stream lifecycle (serialized to the frontend)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "UPPERCASE")]
pub enum StreamState {
    #[default]
    Disconnected,
    Connecting,
    Connected,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamSnapshot {
    pub state: StreamState,
    pub feed: String,
    pub subscribed_symbols: Vec<String>,
    pub connected_at_ms: Option<i64>,
    pub last_activity_ms: Option<i64>,
    pub error_message: Option<String>,
    pub warning_message: Option<String>,
    pub session_phase: SessionPhase,
    pub stale_after_ms: i64,
    /// True only once a real payload has arrived within the staleness window. `connected`
    /// is NOT `live`: a handshake-only session must never be advertised as supplying data.
    pub live: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_webull_bar_timestamp_with_bare_offset() {
        assert_eq!(
            parse_webull_time_ms("2026-09-21T14:35:00.000+0000"),
            Some(1790001300000)
        );
        assert_eq!(
            parse_webull_time_ms("2026-09-21T14:35:00Z"),
            Some(1790001300000)
        );
    }

    #[test]
    fn parses_snapshot_response() {
        let body = r#"[{"symbol":"AAPL","price":"337.6800","open":"335.3700","high":"338.2150","low":"333.0500","volume":"8730017","change":"1.550000","close":"337.6800","pre_close":"336.130000","last_trade_time":1790001669825,"ask":"337.6900","ask_size":"130","bid":"337.6700","bid_size":"10","quote_time":1790001670571}]"#;
        let raw: Vec<RawSnapshot> = serde_json::from_str(body).expect("snapshot must decode");
        let app = raw[0].to_app();
        assert_eq!(app.symbol, "AAPL");
        assert_eq!(app.last_trade_price, Some(337.68));
        assert_eq!(app.previous_close, Some(336.13));
        assert_eq!(app.volume, Some(8_730_017));
        let quote = app.last_quote.unwrap();
        assert_eq!(quote.bid, 337.67);
        assert_eq!(quote.ask, 337.69);
        assert_eq!(quote.bid_size, 10);
        assert_eq!(quote.ask_size, 130);
    }

    #[test]
    fn parses_bars_response() {
        let body = r#"[{"tickerId":"913256135","symbol":"AAPL","time":"2026-09-21T14:35:00.000+0000","open":"337.5650","close":"337.8250","high":"338.2150","low":"337.4201","volume":"411184","trading_session":"RTH"}]"#;
        let raw: Vec<RawBar> = serde_json::from_str(body).expect("bars must decode");
        let bar = raw[0].to_app("1m").unwrap();
        assert_eq!(bar.symbol, "AAPL");
        assert_eq!(bar.timestamp, 1790001300000);
        assert_eq!(bar.volume, 411_184);
        assert_eq!(bar.close, 337.825);
    }
}
