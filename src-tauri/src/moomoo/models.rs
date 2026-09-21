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
    pub gateway_host: String,
    pub gateway_port: u16,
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
}