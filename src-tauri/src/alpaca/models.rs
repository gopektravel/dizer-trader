// Paper Party — Alpaca Market Data: wire schemas, normalized app models, and time helpers.
//
// The Alpaca websocket/REST payloads are typed here at the raw (wire) level and normalized
// into app-level models (`App*`) that are serialized to the frontend. Timestamps are parsed
// from RFC-3339 and normalized to UTC epoch milliseconds so the UI never has to guess about
// timezones (e.g. never the local Philippine wall clock).

use chrono::Datelike;
use serde::{Deserialize, Serialize};

/// Default staleness threshold (ms) between the last received stream message and declaring
/// the feed stale in the UI. 15 s is deliberately comfortable; a smaller value would cause
/// constant false alarms on idle/quiet symbols.
pub const STALE_AFTER_MS: i64 = 15_000;

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

/// Parses an Alpaca RFC-3339 timestamp (fractional seconds and offsets supported) to
/// epoch milliseconds (UTC).
pub fn parse_rfc3339_ms(input: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(input)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// UTC offset for America/New_York at a given UTC timestamp (ms). Uses the US DST rule:
/// DST starts the second Sunday of March (07:00 UTC) and ends the first Sunday of November
/// (06:00 UTC).
pub fn ny_utc_offset_seconds(timestamp_ms: i64) -> i32 {
    let Some(utc) = chrono::DateTime::from_timestamp_millis(timestamp_ms) else {
        return -5 * 3600;
    };
    let year = utc.year();
    let dst_start = nth_sunday_utc_epoch_secs(year, 3, 2) + 7 * 3600;
    let dst_end = nth_sunday_utc_epoch_secs(year, 11, 1) + 6 * 3600;
    let epoch_secs = utc.timestamp();
    if epoch_secs >= dst_start && epoch_secs < dst_end {
        -4 * 3600
    } else {
        -5 * 3600
    }
}

/// Epoch seconds (UTC) of the n-th Sunday (1-indexed) in a month.
fn nth_sunday_utc_epoch_secs(year: i32, month: u32, n: u32) -> i64 {
    let first = chrono::NaiveDate::from_ymd_opt(year, month, 1).expect("valid date");
    let first_weekday = first
        .and_hms_opt(0, 0, 0)
        .expect("valid time")
        .and_utc()
        .weekday()
        .num_days_from_sunday();
    let day: u32 = 1 + (7 - first_weekday) % 7 + (n - 1) * 7;
    chrono::NaiveDate::from_ymd_opt(year, month, day)
        .expect("valid sunday")
        .and_hms_opt(0, 0, 0)
        .expect("valid time")
        .and_utc()
        .timestamp()
}

/// US equities session phase labels in Eastern time. Used so extended-hours data is
/// preserved and shown honestly instead of being bucketed/truncated as "regular hours".
///
/// NOTE: serde `rename_all = "UPPERCASE"` would collapse multi-word variants to
/// "PREMARKET"/"AFTERHOURS"; the frontend contract uses "PRE_MARKET"/"AFTER_HOURS",
/// so each variant is named explicitly. Guards this against silent wire drift.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum SessionPhase {
    #[serde(rename = "CLOSED")]
    Closed,
    #[serde(rename = "PRE_MARKET")]
    PreMarket,
    #[serde(rename = "REGULAR")]
    Regular,
    #[serde(rename = "AFTER_HOURS")]
    AfterHours,
}

/// Session phase for a UTC timestamp, evaluated in America/New_York.
/// Pre-market 04:00–09:29 ET, regular 09:30–15:59 ET, after-hours 16:00–19:59 ET.
/// US equities never trade on weekends; without a day-of-week guard a Saturday/Sunday
/// 09:30 ET would be mislabeled REGULAR.
pub fn session_phase(timestamp_ms: i64) -> SessionPhase {
    let offset = ny_utc_offset_seconds(timestamp_ms);
    if let Some(utc) = chrono::DateTime::from_timestamp_millis(timestamp_ms) {
        if let Some(east) = chrono::FixedOffset::east_opt(offset) {
            let local = utc.with_timezone(&east);
            let weekday = local.weekday().num_days_from_sunday();
            if weekday == 0 || weekday == 6 {
                return SessionPhase::Closed;
            }
        }
    }
    let local_ms = timestamp_ms + (offset as i64) * 1000;
    let minutes_of_day = local_ms.rem_euclid(86_400_000) / 60_000;
    match minutes_of_day {
        0..=239 => SessionPhase::Closed,
        240..=569 => SessionPhase::PreMarket,
        570..=959 => SessionPhase::Regular,
        960..=1199 => SessionPhase::AfterHours,
        _ => SessionPhase::Closed,
    }
}

// ---------------------------------------------------------------------------
// Wire models (raw Alpaca payloads)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct RawQuote {
    /// Snapshot payloads omit the per-item symbol (it lives at the snapshot top level);
    /// stream payloads always carry it. Default to empty so both decode.
    #[serde(rename = "S", default)]
    pub symbol: String,
    #[serde(rename = "ax", default)]
    pub ask_exchange: String,
    #[serde(rename = "ap")]
    pub ask_price: f64,
    #[serde(rename = "as", default)]
    pub ask_size: u64,
    #[serde(rename = "bx", default)]
    pub bid_exchange: String,
    #[serde(rename = "bp")]
    pub bid_price: f64,
    #[serde(rename = "bs", default)]
    pub bid_size: u64,
    #[serde(rename = "c", default)]
    pub conditions: Vec<String>,
    #[serde(rename = "t")]
    pub timestamp: String,
    #[serde(rename = "z", default)]
    pub tape: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RawTrade {
    #[serde(rename = "S", default)]
    pub symbol: String,
    #[serde(rename = "i")]
    pub trade_id: i64,
    #[serde(rename = "x", default)]
    pub exchange: String,
    #[serde(rename = "p")]
    pub price: f64,
    #[serde(rename = "s")]
    pub size: u64,
    #[serde(rename = "c", default)]
    pub conditions: Vec<String>,
    #[serde(rename = "t")]
    pub timestamp: String,
    #[serde(rename = "z", default)]
    pub tape: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RawMinuteBar {
    #[serde(rename = "S", default)]
    pub symbol: String,
    #[serde(rename = "o")]
    pub open: f64,
    #[serde(rename = "h")]
    pub high: f64,
    #[serde(rename = "l")]
    pub low: f64,
    #[serde(rename = "c")]
    pub close: f64,
    #[serde(rename = "v")]
    pub volume: u64,
    #[serde(rename = "vw", default)]
    pub vwap: Option<f64>,
    #[serde(rename = "n", default)]
    pub trade_count: Option<u64>,
    #[serde(rename = "t")]
    pub timestamp: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RestBar {
    #[serde(rename = "o")]
    pub open: f64,
    #[serde(rename = "h")]
    pub high: f64,
    #[serde(rename = "l")]
    pub low: f64,
    #[serde(rename = "c")]
    pub close: f64,
    #[serde(rename = "v")]
    pub volume: u64,
    #[serde(rename = "n", default)]
    pub trade_count: Option<u64>,
    #[serde(rename = "vw", default)]
    pub vwap: Option<f64>,
    #[serde(rename = "t")]
    pub timestamp: String,
}

#[derive(Debug, Deserialize)]
pub struct BarsResponse {
    pub bars: Vec<RestBar>,
    #[serde(rename = "next_page_token", default)]
    pub next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SnapshotResponse {
    #[serde(rename = "latestQuote", default)]
    pub latest_quote: Option<RawQuote>,
    #[serde(rename = "latestTrade", default)]
    pub latest_trade: Option<RawTrade>,
    #[serde(rename = "minuteBar", default)]
    pub minute_bar: Option<RestBar>,
    #[serde(rename = "dailyBar", default)]
    pub daily_bar: Option<RestBar>,
    #[serde(rename = "prevDailyBar", default)]
    pub prev_daily_bar: Option<RestBar>,
}

// ---------------------------------------------------------------------------
// App-level models (serialized to the UI with camelCase keys)
// ---------------------------------------------------------------------------

/// Bid/ask sizes are delivered by Alpaca in round lots (100 shares); we normalize to
/// shares here so the app-level contract is unambiguous.
fn round_lots_to_shares(round_lots: u64) -> u64 {
    round_lots.saturating_mul(100)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppQuote {
    pub symbol: String,
    pub bid: f64,
    pub ask: f64,
    pub bid_size: u64,
    pub ask_size: u64,
    pub bid_exchange: String,
    pub ask_exchange: String,
    pub tape: String,
    pub conditions: Vec<String>,
    pub timestamp_ms: i64,
    pub feed: String,
}

impl RawQuote {
    pub fn to_app(&self, feed: &str) -> Option<AppQuote> {
        let ts = parse_rfc3339_ms(&self.timestamp)?;
        Some(AppQuote {
            symbol: self.symbol.clone(),
            bid: self.bid_price,
            ask: self.ask_price,
            bid_size: round_lots_to_shares(self.bid_size),
            ask_size: round_lots_to_shares(self.ask_size),
            bid_exchange: self.bid_exchange.clone(),
            ask_exchange: self.ask_exchange.clone(),
            tape: self.tape.clone(),
            conditions: self.conditions.clone(),
            timestamp_ms: ts,
            feed: feed.to_string(),
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppTrade {
    pub symbol: String,
    pub trade_id: i64,
    pub price: f64,
    pub size: u64,
    pub exchange: String,
    pub tape: String,
    pub conditions: Vec<String>,
    pub timestamp_ms: i64,
    pub feed: String,
}

impl RawTrade {
    pub fn to_app(&self, feed: &str) -> Option<AppTrade> {
        let ts = parse_rfc3339_ms(&self.timestamp)?;
        Some(AppTrade {
            symbol: self.symbol.clone(),
            trade_id: self.trade_id,
            price: self.price,
            size: self.size,
            exchange: self.exchange.clone(),
            tape: self.tape.clone(),
            conditions: self.conditions.clone(),
            timestamp_ms: ts,
            feed: feed.to_string(),
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppBar {
    pub symbol: String,
    /// "1m" | "5m" | "D"
    pub timeframe: String,
    /// Unix ms (UTC). Left edge of the bar interval.
    pub timestamp: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: u64,
    pub vwap: Option<f64>,
    pub trade_count: Option<u64>,
}

impl RawMinuteBar {
    pub fn to_app(&self, symbol: &str, timeframe: &str) -> Option<AppBar> {
        let ts = parse_rfc3339_ms(&self.timestamp)?;
        Some(AppBar {
            symbol: if self.symbol.is_empty() {
                symbol.to_string()
            } else {
                self.symbol.clone()
            },
            timeframe: timeframe.to_string(),
            timestamp: ts,
            open: self.open,
            high: self.high,
            low: self.low,
            close: self.close,
            volume: self.volume,
            vwap: self.vwap,
            trade_count: self.trade_count,
        })
    }
}

impl RestBar {
    pub fn to_app(&self, symbol: &str, timeframe: &str) -> Option<AppBar> {
        let ts = parse_rfc3339_ms(&self.timestamp)?;
        Some(AppBar {
            symbol: symbol.to_string(),
            timeframe: timeframe.to_string(),
            timestamp: ts,
            open: self.open,
            high: self.high,
            low: self.low,
            close: self.close,
            volume: self.volume,
            vwap: self.vwap,
            trade_count: self.trade_count,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
    pub symbol: String,
    pub last_trade_price: Option<f64>,
    pub last_trade_time_ms: Option<i64>,
    /// Real share size of the latest trade — never a synthesized value.
    pub last_trade_size: Option<u64>,
    pub last_quote: Option<AppQuote>,
    pub minute_bar: Option<AppBar>,
    pub daily_bar: Option<AppBar>,
    pub prev_daily_bar: Option<AppBar>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BarBootstrap {
    pub symbol: String,
    pub one_minute_bars: Vec<AppBar>,
    pub five_minute_bars: Vec<AppBar>,
    /// Daily REST history (last ~12 months; free IEX plan dependent). Best-effort: empty
    /// when the plan/feed cannot supply it, never fabricated.
    pub daily_bars: Vec<AppBar>,
}

/// Stream lifecycle state surfaced to the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum StreamState {
    Disconnected,
    Connecting,
    Connected,
    Reconnecting,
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
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_fractional_rfc3339() {
        assert_eq!(parse_rfc3339_ms("2024-07-24T07:56:53.639713735Z"), Some(1721807813639));
        assert_eq!(parse_rfc3339_ms("2024-07-24T07:56:00Z"), Some(1721807760000));
        assert_eq!(parse_rfc3339_ms("not a timestamp"), None);
    }

    #[test]
    fn ny_offset_follows_us_dst_transitions() {
        // 2024 DST starts Mar 10 (07:00 UTC).
        let before = chrono::DateTime::parse_from_rfc3339("2024-03-10T06:59:59Z").unwrap().timestamp_millis();
        let after = chrono::DateTime::parse_from_rfc3339("2024-03-10T07:00:00Z").unwrap().timestamp_millis();
        assert_eq!(ny_utc_offset_seconds(before), -5 * 3600);
        assert_eq!(ny_utc_offset_seconds(after), -4 * 3600);

        // 2024 DST ends Nov 3 (06:00 UTC).
        let still_edt = chrono::DateTime::parse_from_rfc3339("2024-11-03T05:59:59Z").unwrap().timestamp_millis();
        let est = chrono::DateTime::parse_from_rfc3339("2024-11-03T06:00:00Z").unwrap().timestamp_millis();
        assert_eq!(ny_utc_offset_seconds(still_edt), -4 * 3600);
        assert_eq!(ny_utc_offset_seconds(est), -5 * 3600);

        // Ordinary mid-year/mid-winter sanity checks (with DST = EDT -4, winter = EST -5).
        let july = chrono::DateTime::parse_from_rfc3339("2024-07-01T12:00:00Z").unwrap().timestamp_millis();
        let jan = chrono::DateTime::parse_from_rfc3339("2024-01-15T12:00:00Z").unwrap().timestamp_millis();
        assert_eq!(ny_utc_offset_seconds(july), -4 * 3600);
        assert_eq!(ny_utc_offset_seconds(jan), -5 * 3600);
    }

    #[test]
    fn session_phase_by_eastern_time() {
        // June 2024 (EDT, UTC-4): 13:30Z = 09:30 ET regular.
        let regular = chrono::DateTime::parse_from_rfc3339("2024-06-03T13:30:00Z").unwrap().timestamp_millis();
        let pre = chrono::DateTime::parse_from_rfc3339("2024-06-03T11:00:00Z").unwrap().timestamp_millis();
        let after = chrono::DateTime::parse_from_rfc3339("2024-06-03T21:00:00Z").unwrap().timestamp_millis();
        let overnight = chrono::DateTime::parse_from_rfc3339("2024-06-03T02:00:00Z").unwrap().timestamp_millis();
        assert_eq!(session_phase(regular), SessionPhase::Regular);
        assert_eq!(session_phase(pre), SessionPhase::PreMarket);
        assert_eq!(session_phase(after), SessionPhase::AfterHours);
        assert_eq!(session_phase(overnight), SessionPhase::Closed);
    }

    #[test]
    fn session_phase_serializes_to_frontend_contract() {
        // Regression test: serde rename_all="UPPERCASE" on PreMarket would emit
        // "PREMARKET" (no underscore), which the SESSION_PHASE_LABEL map and the
        // AlpacaSessionPhase type reject — crashing the terminal header render.
        assert_eq!(serde_json::to_string(&SessionPhase::Closed).unwrap(), "\"CLOSED\"");
        assert_eq!(
            serde_json::to_string(&SessionPhase::PreMarket).unwrap(),
            "\"PRE_MARKET\""
        );
        assert_eq!(serde_json::to_string(&SessionPhase::Regular).unwrap(), "\"REGULAR\"");
        assert_eq!(
            serde_json::to_string(&SessionPhase::AfterHours).unwrap(),
            "\"AFTER_HOURS\""
        );
    }

    #[test]
    fn session_phase_is_closed_on_weekends() {
        // Saturday 2026-09-26 13:30:00Z = 09:30 ET REGULAR-window — must still be CLOSED.
        let saturday = chrono::DateTime::parse_from_rfc3339("2026-09-26T13:30:00Z").unwrap().timestamp_millis();
        assert_eq!(session_phase(saturday), SessionPhase::Closed);
        let saturday_pre = chrono::DateTime::parse_from_rfc3339("2026-09-26T11:00:00Z").unwrap().timestamp_millis();
        assert_eq!(session_phase(saturday_pre), SessionPhase::Closed);
        // Sunday 2026-09-27 20:00:00Z = 16:00 ET AFTER_HOURS-window — must still be CLOSED.
        let sunday_after = chrono::DateTime::parse_from_rfc3339("2026-09-27T20:00:00Z").unwrap().timestamp_millis();
        assert_eq!(session_phase(sunday_after), SessionPhase::Closed);
        // The same clock time on a weekday (Fri 2026-09-25 13:30:00Z) is REGULAR.
        let friday = chrono::DateTime::parse_from_rfc3339("2026-09-25T13:30:00Z").unwrap().timestamp_millis();
        assert_eq!(session_phase(friday), SessionPhase::Regular);
    }

    #[test]
    fn snapshot_response_decodes_without_per_item_symbol() {
        // Captured real response (2026-09-18): snapshot quote/trade items omit the
        // "S" symbol field (it sits at the snapshot top level). Regression test so raw
        // wire decoding never regresses to "error decoding response body".
        let body = r#"{"dailyBar":{"c":222.04,"h":222.69,"l":218.04,"n":31581,"o":219.065,"t":"2026-09-18T04:00:00Z","v":2828110,"vw":220.071224},"latestQuote":{"ap":0,"as":0,"ax":" ","bp":208.31,"bs":100,"bx":"V","c":["R"],"t":"2026-09-18T20:00:02.239000165Z","z":"C"},"latestTrade":{"c":["@","T"],"i":31567,"p":221.39,"s":100,"t":"2026-09-18T20:37:21.524654032Z","x":"V","z":"C"},"minuteBar":{"c":221.39,"h":221.39,"l":221.39,"n":1,"o":221.39,"t":"2026-09-18T20:37:00Z","v":100,"vw":221.39},"prevDailyBar":{"c":219.4,"h":219.9,"l":217.145,"n":37135,"o":218.18,"t":"2026-09-17T04:00:00Z","v":2712846,"vw":219.051029},"symbol":"NVDA"}"#;
        let parsed: SnapshotResponse = serde_json::from_str(body).expect("snapshot body must decode");
        let quote = parsed.latest_quote.unwrap();
        assert_eq!(quote.bid_price, 208.31);
        assert_eq!(quote.ask_price, 0.0);
        assert!(quote.symbol.is_empty());
        let trade = parsed.latest_trade.unwrap();
        assert_eq!(trade.price, 221.39);
        assert!(trade.symbol.is_empty());
        assert_eq!(parsed.daily_bar.as_ref().unwrap().volume, 2_828_110);
        let app = quote.to_app("iex").unwrap();
        assert_eq!(app.feed, "iex");
        assert_eq!(quote.to_app("iex").unwrap().bid_size, 10_000);
    }

    #[test]
    fn quote_size_normalized_to_shares() {
        let q = RawQuote {
            symbol: "NVDA".into(),
            ask_exchange: "R".into(),
            ask_price: 135.77,
            ask_size: 5,
            bid_exchange: "O".into(),
            bid_price: 133.85,
            bid_size: 4,
            conditions: vec!["R".into()],
            timestamp: "2024-07-24T07:56:53.639713735Z".into(),
            tape: "A".into(),
        };
        let app = q.to_app("iex").unwrap();
        assert_eq!(app.bid_size, 400);
        assert_eq!(app.ask_size, 500);
        assert_eq!(app.timestamp_ms, 1721807813639);
    }

    #[test]
    fn raw_minute_bar_maps_to_app_bar() {
        let raw = RawMinuteBar {
            symbol: String::new(),
            open: 132.65,
            high: 136.0,
            low: 132.12,
            close: 134.65,
            volume: 205,
            vwap: Some(133.7),
            trade_count: Some(16),
            timestamp: "2024-07-24T07:56:00Z".into(),
        };
        let bar = raw.to_app("FAKEPACA", "1m").unwrap();
        assert_eq!(bar.symbol, "FAKEPACA");
        assert_eq!(bar.timeframe, "1m");
        assert_eq!(bar.volume, 205);
        assert_eq!(bar.timestamp, 1721807760000);
    }
}