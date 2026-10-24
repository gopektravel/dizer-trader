// Paper Party — Webull Market Data backend client.
//
// Two transports, one honest feed:
//   * Signed HTTPS (HMAC-SHA256) for the L1 snapshot, intraday bars, and — critically —
//     the streaming subscription management that tells the MQTT broker which symbols to
//     push.
//   * MQTT 3.1.1 over TLS for the actual real-time pushes (snapshot / quote / tick).
//
// The provider only ever reports CONNECTED once the MQTT session is established, and never
// claims REALTIME supply until real payloads arrive. Credentials are read from the backend
// environment and never cross into the frontend.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use super::crypto;
use super::models::{
    AppQuote, AppTrade, RawBar, RawSnapshot, StreamSnapshot, StreamState, STALE_AFTER_MS,
};
use super::bars_scheduler::{self, BarsRequestClass};
use super::protocol::{self, PACKET_CONNACK, PACKET_PUBLISH};
use crate::alpaca::models::session_phase;

const CATEGORY: &str = "US_STOCK";
const HTTP_TIMEOUT_SECS: u64 = 30;
const MQTT_KEEPALIVE_SECS: u64 = 30;
const READ_POLL_MS: u64 = 200;
const PROD_BARS_REQUEST_SPACING_MS: u64 = 1_050;
const SANDBOX_BARS_REQUEST_SPACING_MS: u64 = 2_050;

/// Webull documents the historical-bars endpoint at one request per second per app key.
/// Commands create short-lived clients concurrently, so pacing must be process-wide.
///
/// Pacing itself is delegated to the shared scheduler in `super::bars_scheduler`. This
/// module only declares the ENVIRONMENT-SPECIFIC SPACING; the scheduler decides who goes
/// next and in what order. The published limits (2026-08) are sandbox 30/60s and
/// production 60/60s.
fn bars_request_spacing(sandbox: bool) -> Duration {
    Duration::from_millis(if sandbox {
        SANDBOX_BARS_REQUEST_SPACING_MS
    } else {
        PROD_BARS_REQUEST_SPACING_MS
    })
}

/// Per-request scheduling context, carried through every page of a walk.
///
/// One decision - is this the paint path or background enrichment, and has the caller
/// already given up - therefore applies to the whole request instead of being re-guessed at
/// each layer. Without it a deep walk could not be distinguished from a chart paint, and an
/// abandoned request could not stop consuming rate-limit slots.
#[derive(Clone, Default)]
pub struct BarsRequestContext {
    /// Which paint path this request belongs to. Drives queue priority.
    pub class: BarsRequestClass,
    /// Cooperative cancellation flag controlled by the frontend's request id.
    pub cancel: Option<Arc<AtomicBool>>,
}

impl BarsRequestContext {
    pub fn fast() -> Self {
        Self {
            class: BarsRequestClass::FastPaint,
            cancel: None,
        }
    }

    pub fn deep(cancel: Option<Arc<AtomicBool>>) -> Self {
        Self {
            class: BarsRequestClass::DeepEnrichment,
            cancel,
        }
    }

    pub fn with_cancel(mut self, cancel: Option<Arc<AtomicBool>>) -> Self {
        self.cancel = cancel;
        self
    }

    /// True once the caller has given up. Distinct from a provider failure: no request is
    /// sent, and no partial series is ever fabricated in its place.
    fn is_cancelled(&self) -> bool {
        bars_scheduler::is_cancelled(&self.cancel)
    }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug)]
pub enum WebullError {
    Missing(&'static str),
    Http(String),
    Decode(String),
    /// The caller gave up before the request completed. This is NOT a provider failure and
    /// must never be presented as one: no request reached Webull, so there is nothing to
    /// record against the provider's health, and no partial series may be salvaged.
    Cancelled,
}

impl WebullError {
    pub fn message(&self) -> String {
        match self {
            WebullError::Missing(name) => format!("{} is not set in the backend environment.", name),
            WebullError::Http(message) => message.clone(),
            WebullError::Decode(message) => format!("Failed to decode Webull response: {}", message),
            WebullError::Cancelled => {
                "Webull bars request was superseded by newer work.".to_string()
            }
        }
    }

    /// True for caller-side abandonment. Callers must NOT treat this as provider trouble.
    pub fn is_cancelled(&self) -> bool {
        matches!(self, WebullError::Cancelled)
    }
}

impl std::fmt::Display for WebullError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message())
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn env_var(name: &'static str) -> Result<String, WebullError> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or(WebullError::Missing(name))
}

fn webull_uses_sandbox(value: Option<&str>) -> bool {
    matches!(value.map(|v| v.trim().to_ascii_lowercase()).as_deref(), Some("sandbox" | "test" | "testing"))
}

fn historical_bars_body(
    symbol: &str,
    timespan: &str,
    count: usize,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
) -> String {
    let mut body = serde_json::json!({
        "symbols": [symbol],
        "category": CATEGORY,
        "timespan": timespan,
        "count": count.clamp(1, WebullClient::WEBULL_BARS_MAX_COUNT).to_string(),
        "real_time_required": true,
        "trading_sessions": "PRE,RTH,ATH"
    });
    if let Some(start) = start_ms {
        body["start_time"] = serde_json::json!(start);
    }
    if let Some(end) = end_ms {
        body["end_time"] = serde_json::json!(end);
    }
    body.to_string()
}

#[derive(serde::Deserialize)]
struct BatchBarsResponse {
    #[serde(default)]
    result: Vec<SymbolBarsResponse>,
}

#[derive(serde::Deserialize)]
struct SymbolBarsResponse {
    #[serde(default)]
    symbol: String,
    #[serde(default)]
    result: Vec<RawBar>,
}

fn decode_batch_bars(body: &str, requested_symbol: &str) -> Result<Vec<RawBar>, WebullError> {
    let response: BatchBarsResponse =
        serde_json::from_str(body).map_err(|err| WebullError::Decode(err.to_string()))?;
    let mut bars = Vec::new();
    for group in response.result {
        if !group.symbol.eq_ignore_ascii_case(requested_symbol) {
            continue;
        }
        for mut bar in group.result {
            // Current batch payload carries the provider symbol on the enclosing group.
            // Preserve an explicit per-bar symbol if Webull adds one in a future payload.
            if bar.symbol.is_empty() {
                bar.symbol = group.symbol.clone();
            }
            bars.push(bar);
        }
    }
    Ok(bars)
}

fn random_hex(bytes: usize) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seed = format!("{}-{}-{}", nanos, counter, std::process::id());
    let hex = crypto::md5_hex_upper(seed.as_bytes());
    hex[..(bytes * 2).min(hex.len())].to_string()
}

/// Parses a streaming timestamp that may be epoch ms, epoch seconds, or ISO-8601.
fn parse_stream_time_ms(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(raw) = trimmed.parse::<i64>() {
        // Heuristically normalize seconds vs milliseconds.
        return Some(if raw > 10_000_000_000 { raw } else { raw * 1000 });
    }
    super::models::parse_webull_time_ms(trimmed)
}

// ---------------------------------------------------------------------------
// Signed HTTP client
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct Credentials {
    pub app_key: String,
    pub app_secret: String,
}

#[derive(Debug, Clone)]
pub struct WebullClient {
    pub credentials: Credentials,
    pub host: String,
    pub mqtt_host: String,
    pub mqtt_port: u16,
    pub feed: String,
    http: reqwest::Client,
}

impl WebullClient {
    pub fn from_env() -> Result<Self, WebullError> {
        let app_key = env_var("WEBULL_APP_KEY")?;
        let app_secret = env_var("WEBULL_APP_SECRET")?;

        // Production credentials are the expected default for this market-data app;
        // tests/sandbox remain opt-in via WEBULL_ENV=sandbox (or test/testing).
        let sandbox = webull_uses_sandbox(std::env::var("WEBULL_ENV").ok().as_deref());

        let host = std::env::var("WEBULL_HOST")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                if sandbox {
                    "api.sandbox.webull.com".to_string()
                } else {
                    "api.webull.com".to_string()
                }
            });
        let mqtt_host = std::env::var("WEBULL_MQTT_HOST")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                if sandbox {
                    "data-api.sandbox.webull.com".to_string()
                } else {
                    "data-api.webull.com".to_string()
                }
            });
        let mqtt_port = std::env::var("WEBULL_MQTT_PORT")
            .ok()
            .and_then(|v| v.trim().parse::<u16>().ok())
            .unwrap_or(1883);

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(HTTP_TIMEOUT_SECS))
            .user_agent("dizer-trader/0.1")
            .build()
            .map_err(|err| WebullError::Http(err.to_string()))?;

        Ok(WebullClient {
            credentials: Credentials { app_key, app_secret },
            host,
            mqtt_host,
            mqtt_port,
            feed: if sandbox { "sandbox" } else { "prod" }.to_string(),
            http,
        })
    }

    async fn signed_request(
        &self,
        method: reqwest::Method,
        path: &str,
        query: &[(String, String)],
        body: Option<String>,
        version: &str,
    ) -> Result<String, WebullError> {
        let timestamp = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let nonce = random_hex(16);
        let signature = crypto::sign(
            path,
            query,
            body.as_deref(),
            &self.credentials.app_key,
            &self.credentials.app_secret,
            &self.host,
            &timestamp,
            &nonce,
        );

        let url = format!("https://{}{}", self.host, path);
        let mut request = self
            .http
            .request(method, url)
            .header("x-app-key", &self.credentials.app_key)
            .header("x-timestamp", &timestamp)
            .header("x-signature", &signature)
            .header("x-signature-algorithm", "HMAC-SHA256")
            .header("x-signature-version", "1.0")
            .header("x-signature-nonce", &nonce)
            .header("x-version", version);

        if !query.is_empty() {
            let pairs: Vec<(&str, &str)> =
                query.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
            request = request.query(&pairs);
        }
        if let Some(body) = body {
            request = request.header("Content-Type", "application/json").body(body);
        }

        let response = request
            .send()
            .await
            .map_err(|err| WebullError::Http(format!("Webull request failed: {}", err)))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|err| WebullError::Http(format!("Webull response read failed: {}", err)))?;

        if !status.is_success() {
            let snippet: String = text.chars().take(400).collect();
            return Err(WebullError::Http(format!(
                "Webull {} {} -> HTTP {}: {}",
                path,
                if snippet.trim().is_empty() { "(empty body)" } else { &snippet },
                status.as_u16(),
                "check entitlement / environment"
            )));
        }
        Ok(text)
    }

    /// Intraday 1-minute bars (most recent `count`, bounded by the caller).
    pub async fn get_bars(&self, symbol: &str) -> Result<Vec<RawBar>, WebullError> {
        self.get_bars_with_count(symbol, 500).await
    }

    /// One single-page intraday request with an explicit scheduling context.
    pub async fn get_bars_with_window_ctx(
        &self,
        symbol: &str,
        count: usize,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
        ctx: &BarsRequestContext,
    ) -> Result<Vec<RawBar>, WebullError> {
        self.get_bars_with_window(symbol, count, start_ms, end_ms, ctx)
            .await
    }

    /// Current batch-bars API maximum documented by Webull's maintained SDK.
    pub const WEBULL_BARS_MAX_COUNT: usize = 1_200;
    /// Manager retention ceiling; deeper history is assembled from genuine 1,200-bar
    /// provider pages using decreasing `end_time` cursors.
    pub const WEBULL_HISTORY_MAX_COUNT: usize = 10_000;

    pub async fn get_bars_with_count(&self, symbol: &str, count: usize) -> Result<Vec<RawBar>, WebullError> {
        self.get_bars_with_window(symbol, count, None, None, &BarsRequestContext::fast())
            .await
    }

    pub async fn get_bars_with_window(
        &self,
        symbol: &str,
        count: usize,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
        ctx: &BarsRequestContext,
    ) -> Result<Vec<RawBar>, WebullError> {
        let body = self
            .request_bars(symbol, "M1", count, start_ms, end_ms, ctx)
            .await?;
        decode_batch_bars(&body, symbol)
    }

    pub async fn get_bars_paged(
        &self,
        symbol: &str,
        total_limit: usize,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
        ctx: &BarsRequestContext,
    ) -> Result<Vec<RawBar>, WebullError> {
        let target = total_limit.clamp(1, Self::WEBULL_HISTORY_MAX_COUNT);
        let mut by_timestamp = std::collections::BTreeMap::<i64, RawBar>::new();
        let mut cursor_end = end_ms;

        while by_timestamp.len() < target {
            // Checked at the TOP of every page iteration. A ten-page walk that the caller
            // has already abandoned stops here instead of continuing to claim rate-limit
            // slots that the CURRENT chart paint needs.
            if ctx.is_cancelled() {
                return Err(WebullError::Cancelled);
            }
            let request_count = (target - by_timestamp.len()).min(Self::WEBULL_BARS_MAX_COUNT);
            let page = self
                .get_bars_with_window(symbol, request_count, start_ms, cursor_end, ctx)
                .await?;
            if page.is_empty() {
                break;
            }

            let page_len = page.len();
            let mut oldest_ms: Option<i64> = None;
            for bar in page {
                let Some(timestamp) = super::models::parse_webull_time_ms(&bar.time) else {
                    continue;
                };
                if start_ms.is_some_and(|start| timestamp < start)
                    || end_ms.is_some_and(|end| timestamp > end)
                {
                    continue;
                }
                oldest_ms = Some(oldest_ms.map_or(timestamp, |oldest| oldest.min(timestamp)));
                by_timestamp.insert(timestamp, bar);
            }

            let Some(oldest) = oldest_ms else {
                break;
            };
            if start_ms.is_some_and(|start| oldest <= start) || page_len < request_count {
                break;
            }
            let next_end = oldest.saturating_sub(1);
            if cursor_end.is_some_and(|current| next_end >= current) {
                break;
            }
            cursor_end = Some(next_end);
        }

        let mut bars = by_timestamp.into_values().collect::<Vec<_>>();
        if bars.len() > target {
            bars = bars.split_off(bars.len() - target);
        }
        Ok(bars)
    }

    /// Daily bars (timespan D) for real long-term DAILY-chart context. Best-effort:
    /// callers treat an error as an empty series — never fabricated. (The API rejected
    /// `D1` with UNSUPPORTED_TIMESPAN; the supported key is `D`.)
    pub async fn get_daily_bars(&self, symbol: &str) -> Result<Vec<RawBar>, WebullError> {
        self.get_daily_bars_ctx(symbol, &BarsRequestContext::deep(None)).await
    }

    /// Daily bars with an explicit scheduling context. DAILY history is a completed-day
    /// series used for long-term context, so it is classified as background enrichment: it
    /// must never delay a chart paint.
    pub async fn get_daily_bars_ctx(
        &self,
        symbol: &str,
        ctx: &BarsRequestContext,
    ) -> Result<Vec<RawBar>, WebullError> {
        let body = self.request_bars(symbol, "D", 400, None, None, ctx).await?;
        decode_batch_bars(&body, symbol)
    }

    async fn request_bars(
        &self,
        symbol: &str,
        timespan: &str,
        count: usize,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
        ctx: &BarsRequestContext,
    ) -> Result<String, WebullError> {
        let request_body = historical_bars_body(symbol, timespan, count, start_ms, end_ms);
        // A bounded retry handles an external process hitting the same app-key limit at the
        // same instant. Retries never alter data, and every retry RE-ENTERS THE SCHEDULER,
        // so a retry can never slip past the rate limit either.
        for attempt in 0..3 {
            // Cancellation is re-checked here as well as inside the scheduler: if the caller
            // gave up while this request was queued, no HTTP request is sent at all and no
            // rate-limit slot is consumed.
            if ctx.is_cancelled() {
                return Err(WebullError::Cancelled);
            }
            match bars_scheduler::scheduler()
                .admit(bars_request_spacing(self.feed == "sandbox"), ctx.class, ctx.cancel.clone())
                .await
            {
                Ok(permit) => {
                    let _ = permit;
                }
                Err(bars_scheduler::BarsGateError::Cancelled) => {
                    return Err(WebullError::Cancelled)
                }
            }
            if ctx.is_cancelled() {
                return Err(WebullError::Cancelled);
            }
            let result = self
                .signed_request(
                    reqwest::Method::POST,
                    "/market-data/stocks/bars/list",
                    &[],
                    Some(request_body.clone()),
                    "v3",
                )
                .await;
            match result {
                Err(WebullError::Http(message))
                    if attempt < 2
                        && (message.contains("HTTP 429")
                            || message.contains("request failed")
                            || message.contains("response read failed")) => {}
                other => return other,
            }
        }
        unreachable!("bounded bars request loop always returns")
    }

    /// Level 1 day-context snapshot for one symbol.
    pub async fn get_snapshot(&self, symbol: &str) -> Result<Option<RawSnapshot>, WebullError> {
        let query = vec![
            ("symbols".to_string(), symbol.to_string()),
            ("category".to_string(), CATEGORY.to_string()),
            ("extend_hour_required".to_string(), "true".to_string()),
            ("overnight_required".to_string(), "false".to_string()),
        ];
        let body = self
            .signed_request(
                reqwest::Method::GET,
                "/market-data/stocks/snapshots/list",
                &query,
                None,
                "v3",
            )
            .await?;
        let parsed: Vec<RawSnapshot> =
            serde_json::from_str(&body).map_err(|err| WebullError::Decode(err.to_string()))?;
        Ok(parsed.into_iter().next())
    }

    fn streaming_body(session_id: &str, symbols: &[String], unsubscribe_all: bool) -> String {
        let symbols_json = symbols
            .iter()
            .map(|symbol| format!("\"{}\"", symbol))
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "{{\"session_id\":\"{}\",\"symbols\":[{}],\"category\":\"{}\",\"sub_types\":[\"SNAPSHOT\",\"QUOTE\",\"TICK\"],\"unsubscribe_all\":{}}}",
            session_id, symbols_json, CATEGORY, unsubscribe_all
        )
    }

    pub async fn http_subscribe(
        &self,
        session_id: &str,
        symbols: &[String],
    ) -> Result<(), WebullError> {
        let body = Self::streaming_body(session_id, symbols, false);
        self.signed_request(
            reqwest::Method::POST,
            "/market-data/streaming/subscribe",
            &[],
            Some(body),
            "v3",
        )
        .await
        .map(|_| ())
    }

    pub async fn http_unsubscribe(
        &self,
        session_id: &str,
        symbols: &[String],
    ) -> Result<(), WebullError> {
        let body = Self::streaming_body(session_id, symbols, false);
        self.signed_request(
            reqwest::Method::POST,
            "/market-data/streaming/unsubscribe",
            &[],
            Some(body),
            "v3",
        )
        .await
        .map(|_| ())
    }
}

// ---------------------------------------------------------------------------
// Shared stream state
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
struct SymbolState {
    bid: f64,
    ask: f64,
    bid_size: u64,
    ask_size: u64,
    last: f64,
    last_size: u64,
    timestamp_ms: i64,
}

#[derive(Debug, Default)]
struct StreamInner {
    state: StreamState,
    feed: String,
    session_id: Option<String>,
    subscribed: BTreeSet<String>,
    symbols: HashMap<String, SymbolState>,
    connected_at_ms: Option<i64>,
    last_activity_ms: Option<i64>,
    error_message: Option<String>,
    warning_message: Option<String>,
}

pub struct StreamShared {
    inner: Mutex<StreamInner>,
    pub subscriptions_dirty: AtomicBool,
    pub shutdown: AtomicBool,
}

impl Default for StreamShared {
    fn default() -> Self {
        StreamShared {
            inner: Mutex::new(StreamInner {
                state: StreamState::Disconnected,
                ..StreamInner::default()
            }),
            subscriptions_dirty: AtomicBool::new(false),
            shutdown: AtomicBool::new(false),
        }
    }
}

impl StreamShared {
    fn lock(&self) -> std::sync::MutexGuard<'_, StreamInner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn configure(&self, feed: String) {
        let mut inner = self.lock();
        inner.feed = feed;
    }

    pub fn set_state(&self, state: StreamState, error: Option<String>) {
        let mut inner = self.lock();
        inner.state = state;
        inner.error_message = error;
        if state == StreamState::Connected {
            inner.connected_at_ms = Some(now_ms());
            inner.warning_message = None;
        }
    }

    fn set_session_id(&self, session_id: Option<String>) {
        self.lock().session_id = session_id;
    }

    pub fn session_id(&self) -> Option<String> {
        self.lock().session_id.clone()
    }

    pub fn set_warning(&self, warning: Option<String>) {
        self.lock().warning_message = warning;
    }

    fn touch_activity(&self) {
        self.lock().last_activity_ms = Some(now_ms());
    }

    pub fn subscribe(&self, symbol: &str) -> bool {
        let inserted = self.lock().subscribed.insert(symbol.to_string());
        if inserted {
            self.subscriptions_dirty.store(true, Ordering::Release);
        }
        inserted
    }

    pub fn remove(&self, symbol: &str) -> bool {
        let removed = self.lock().subscribed.remove(symbol);
        if removed {
            self.subscriptions_dirty.store(true, Ordering::Release);
        }
        removed
    }

    fn subscribed_symbols(&self) -> Vec<String> {
        self.lock().subscribed.iter().cloned().collect()
    }

    pub fn snapshot(&self) -> StreamSnapshot {
        let inner = self.lock();
        let live = inner
            .last_activity_ms
            .map(|last| now_ms() - last <= STALE_AFTER_MS)
            .unwrap_or(false);
        StreamSnapshot {
            state: inner.state,
            feed: inner.feed.clone(),
            subscribed_symbols: inner.subscribed.iter().cloned().collect(),
            connected_at_ms: inner.connected_at_ms,
            last_activity_ms: inner.last_activity_ms,
            error_message: inner.error_message.clone(),
            warning_message: inner.warning_message.clone(),
            session_phase: session_phase(now_ms()),
            stale_after_ms: STALE_AFTER_MS,
            live,
        }
    }

    fn apply_quote(&self, symbol: &str, bid: f64, ask: f64, bid_size: u64, ask_size: u64, timestamp_ms: i64) -> AppQuote {
        let mut inner = self.lock();
        let state = inner.symbols.entry(symbol.to_string()).or_default();
        if bid > 0.0 {
            state.bid = bid;
            state.bid_size = bid_size;
        }
        if ask > 0.0 {
            state.ask = ask;
            state.ask_size = ask_size;
        }
        if timestamp_ms > 0 {
            state.timestamp_ms = timestamp_ms;
        }
        AppQuote {
            symbol: symbol.to_string(),
            bid: state.bid,
            ask: state.ask,
            bid_size: state.bid_size,
            ask_size: state.ask_size,
            last: state.last,
            last_size: state.last_size,
            exchange: "WEBULL".to_string(),
            timestamp_ms: state.timestamp_ms,
        }
    }

    fn apply_snapshot(&self, symbol: &str, last: f64, print_size: u64, timestamp_ms: i64) -> AppQuote {
        let mut inner = self.lock();
        let state = inner.symbols.entry(symbol.to_string()).or_default();
        if last > 0.0 {
            state.last = last;
            // Only a genuine per-print size may overwrite the last-trade size. The
            // streaming "snapshot" topic carries cumulative day volume — callers pass
            // 0 there so a full refresh can never masquerade day volume as a print size.
            if print_size > 0 {
                state.last_size = print_size;
            }
        }
        if timestamp_ms > 0 {
            state.timestamp_ms = timestamp_ms;
        }
        AppQuote {
            symbol: symbol.to_string(),
            bid: state.bid,
            ask: state.ask,
            bid_size: state.bid_size,
            ask_size: state.ask_size,
            last: state.last,
            last_size: state.last_size,
            exchange: "WEBULL".to_string(),
            timestamp_ms: state.timestamp_ms,
        }
    }
}

// ---------------------------------------------------------------------------
// Streaming loop
// ---------------------------------------------------------------------------

fn emit_state(app: &AppHandle, core: &Arc<StreamShared>) {
    let _ = app.emit("webull:state", core.snapshot());
}

fn emit_quote(app: &AppHandle, quote: &AppQuote) {
    let _ = app.emit("webull:quote", quote);
}

fn emit_trade(app: &AppHandle, trade: &AppTrade) {
    let _ = app.emit("webull:trade", trade);
}

async fn read_packet<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> std::io::Result<Option<(u8, u8, Vec<u8>)>> {
    let mut first = [0u8; 1];
    stream.read_exact(&mut first).await?;
    let packet_type = first[0] >> 4;
    let flags = first[0] & 0x0f;

    let mut multiplier = 1usize;
    let mut length = 0usize;
    loop {
        let mut byte = [0u8; 1];
        stream.read_exact(&mut byte).await?;
        length += ((byte[0] & 0x7f) as usize) * multiplier;
        if byte[0] & 0x80 == 0 {
            break;
        }
        multiplier = multiplier.saturating_mul(128);
        if multiplier > 128 * 128 * 128 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "malformed MQTT remaining length",
            ));
        }
    }

    let mut payload = vec![0u8; length];
    if length > 0 {
        stream.read_exact(&mut payload).await?;
    }
    Ok(Some((packet_type, flags, payload)))
}

/// Decodes one PUBLISH and emits the relevant event. Returns the packet id to acknowledge
/// when the broker used QoS > 0.
fn handle_publish(app: &AppHandle, core: &Arc<StreamShared>, flags: u8, data: &[u8]) -> Option<u16> {
    let Some(publish) = protocol::parse_publish(flags, data) else {
        return None;
    };
    let ack = if publish.qos > 0 {
        Some(publish.packet_id)
    } else {
        None
    };

    match publish.topic.as_str() {
        "quote" => {
            let msg = protocol::parse_quote(&publish.payload);
            let symbol = msg.basic.symbol;
            if symbol.is_empty() {
                return ack;
            }
            let best_ask = msg.asks.first();
            let best_bid = msg.bids.first();
            let timestamp_ms = parse_stream_time_ms(&msg.basic.timestamp).unwrap_or_else(now_ms);
            let quote = core.apply_quote(
                &symbol,
                best_bid.and_then(|l| super::models::parse_f64(&l.price)).unwrap_or(0.0),
                best_ask.and_then(|l| super::models::parse_f64(&l.price)).unwrap_or(0.0),
                best_bid.and_then(|l| super::models::parse_u64(&l.size)).unwrap_or(0),
                best_ask.and_then(|l| super::models::parse_u64(&l.size)).unwrap_or(0),
                timestamp_ms,
            );
            emit_quote(app, &quote);
        }
        "snapshot" => {
            let msg = protocol::parse_snapshot(&publish.payload);
            let symbol = msg.basic.symbol;
            if symbol.is_empty() {
                return ack;
            }
            let last = super::models::parse_f64(&msg.price).unwrap_or(0.0);
            // Cumulative day volume, NOT a per-print size — passing 0 keeps the
            // last-trade size from the most recent genuine tick intact.
            let timestamp_ms = parse_stream_time_ms(&msg.trade_time).unwrap_or_else(now_ms);
            let quote = core.apply_snapshot(&symbol, last, 0, timestamp_ms);
            emit_quote(app, &quote);
        }
        "tick" => {
            let msg = protocol::parse_tick(&publish.payload);
            let symbol = msg.basic.symbol;
            if symbol.is_empty() {
                return ack;
            }
            let price = super::models::parse_f64(&msg.price).unwrap_or(0.0);
            let size = super::models::parse_u64(&msg.volume).unwrap_or(0);
            let timestamp_ms = parse_stream_time_ms(&msg.time).unwrap_or_else(now_ms);
            let _ = core.apply_snapshot(&symbol, price, size, timestamp_ms);
            emit_trade(
                app,
                &AppTrade {
                    symbol,
                    trade_id: 0,
                    price,
                    size,
                    exchange: "WEBULL".to_string(),
                    condition: msg.side,
                    timestamp_ms,
                },
            );
        }
        "notice" => {
            let notice = String::from_utf8_lossy(&publish.payload).trim().to_string();
            if !notice.is_empty() {
                core.set_warning(Some(notice));
            }
        }
        _ => {}
    }

    ack
}

pub async fn run_stream(app: AppHandle, core: Arc<StreamShared>, client: WebullClient) {
    core.set_state(StreamState::Connecting, None);
    emit_state(&app, &core);

    let session_id = random_hex(16);
    core.set_session_id(Some(session_id.clone()));

    let address = format!("{}:{}", client.mqtt_host, client.mqtt_port);
    let tcp = match tokio::net::TcpStream::connect(&address).await {
        Ok(stream) => stream,
        Err(err) => {
            core.set_state(
                StreamState::Error,
                Some(format!("Webull MQTT connect to {} failed: {}", address, err)),
            );
            emit_state(&app, &core);
            return;
        }
    };

    let connector = match native_tls::TlsConnector::new() {
        Ok(connector) => tokio_native_tls::TlsConnector::from(connector),
        Err(err) => {
            core.set_state(StreamState::Error, Some(format!("TLS init failed: {}", err)));
            emit_state(&app, &core);
            return;
        }
    };
    let mut stream = match connector.connect(&client.mqtt_host, tcp).await {
        Ok(stream) => stream,
        Err(err) => {
            core.set_state(StreamState::Error, Some(format!("Webull TLS handshake failed: {}", err)));
            emit_state(&app, &core);
            return;
        }
    };

    let password = random_hex(16);
    let connect = protocol::encode_connect(&session_id, &client.credentials.app_key, &password);
    if let Err(err) = stream.write_all(&connect).await {
        core.set_state(StreamState::Error, Some(format!("Webull MQTT CONNECT failed: {}", err)));
        emit_state(&app, &core);
        return;
    }

    match tokio::time::timeout(Duration::from_secs(15), read_packet(&mut stream)).await {
        Ok(Ok(Some((packet_type, _, payload))))
            if packet_type == PACKET_CONNACK && payload.len() >= 2 && payload[1] == 0 => {}
        other => {
            core.set_state(
                StreamState::Error,
                Some(format!("Webull MQTT CONNACK rejected: {:?}", other)),
            );
            emit_state(&app, &core);
            return;
        }
    }

    core.set_state(StreamState::Connected, None);
    emit_state(&app, &core);

    let mut last_ping = Instant::now();
    loop {
        if core.shutdown.load(Ordering::Acquire) {
            break;
        }

        if core.subscriptions_dirty.swap(false, Ordering::AcqRel) {
            let symbols = core.subscribed_symbols();
            if !symbols.is_empty() {
                match client.http_subscribe(&session_id, &symbols).await {
                    Ok(()) => core.set_warning(None),
                    Err(err) => core.set_warning(Some(err.message())),
                }
            }
            emit_state(&app, &core);
        }

        match tokio::time::timeout(
            Duration::from_millis(READ_POLL_MS),
            read_packet(&mut stream),
        )
        .await
        {
            Ok(Ok(Some((packet_type, flags, payload)))) => {
                core.touch_activity();
                if packet_type == PACKET_PUBLISH {
                    if let Some(packet_id) = handle_publish(&app, &core, flags, &payload) {
                        let _ = stream.write_all(&protocol::encode_puback(packet_id)).await;
                    }
                }
            }
            Ok(Ok(None)) => {}
            Ok(Err(err)) => {
                core.set_warning(Some(format!("Webull stream error: {}", err)));
                break;
            }
            Err(_) => {}
        }

        if last_ping.elapsed() >= Duration::from_secs(MQTT_KEEPALIVE_SECS) {
            if stream.write_all(&protocol::encode_pingreq()).await.is_err() {
                break;
            }
            last_ping = Instant::now();
        }
    }

    let _ = stream.write_all(&protocol::encode_disconnect()).await;
    core.set_session_id(None);
    core.set_state(StreamState::Disconnected, None);
    emit_state(&app, &core);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_is_default_and_sandbox_is_explicit() {
        assert!(!webull_uses_sandbox(None));
        assert!(!webull_uses_sandbox(Some("production")));
        assert!(!webull_uses_sandbox(Some("live")));
        assert!(webull_uses_sandbox(Some("sandbox")));
        assert!(webull_uses_sandbox(Some("TEST")));
    }

    #[test]
    fn historical_minute_request_explicitly_includes_extended_sessions_without_overnight() {
        let body: serde_json::Value =
            serde_json::from_str(&historical_bars_body("SPY", "M1", 1_650, None, None)).unwrap();
        assert_eq!(body["timespan"], "M1");
        assert_eq!(body["count"], "1200");
        assert_eq!(body["trading_sessions"], "PRE,RTH,ATH");
        assert!(body.get("overnight_required").is_none());
    }

    #[test]
    fn current_batch_bar_envelope_preserves_provider_symbol() {
        let body = r#"{"result":[{"symbol":"SPY","result":[{"time":"2026-09-28T19:41:00.000+0000","open":"765.18","close":"765.34","high":"765.42","low":"765.165","volume":"201647","trading_session":"RTH"}]}]}"#;
        let bars = decode_batch_bars(body, "SPY").expect("current response must decode");
        assert_eq!(bars.len(), 1);
        assert_eq!(bars[0].symbol, "SPY");
        assert_eq!(bars[0].close, "765.34");
    }

    /// Quote topic apply sets bid/ask and their sizes from the best levels.
    #[test]
    fn quote_apply_merges_bid_and_ask() {
        let core = StreamShared::default();
        let quote = core.apply_quote("AAPL", 337.67, 337.69, 10, 130, 1000);
        assert_eq!(quote.symbol, "AAPL");
        assert_eq!(quote.bid, 337.67);
        assert_eq!(quote.bid_size, 10);
        assert_eq!(quote.ask, 337.69);
        assert_eq!(quote.ask_size, 130);
        assert_eq!(quote.timestamp_ms, 1000);
    }

    /// A full "snapshot" refresh updates last/price but must NEVER overwrite the
    /// last-trade size with cumulative day volume (0 is passed by the caller).
    #[test]
    fn snapshot_apply_preserves_last_trade_size() {
        let core = StreamShared::default();
        core.apply_quote("AAPL", 337.65, 337.70, 5, 9, 1000);
        // A genuine tick first records a real print size.
        core.apply_snapshot("AAPL", 337.68, 100, 1001);
        // Then a full snapshot refresh arrives: price 337.66, cumulative volume huge —
        // the recorded last-trade SIZE (100) must be preserved, not replaced.
        let refresh = core.apply_snapshot("AAPL", 337.66, 0, 1002);
        assert_eq!(refresh.last, 337.66);
        assert_eq!(refresh.last_size, 100);
    }

    /// The tick path (snapshot apply with a real per-print size) advances last_size.
    #[test]
    fn snapshot_apply_records_tick_print_size() {
        let core = StreamShared::default();
        core.apply_snapshot("AAPL", 337.60, 0, 1000);
        let ticked = core.apply_snapshot("AAPL", 337.61, 250, 1001);
        assert_eq!(ticked.last, 337.61);
        assert_eq!(ticked.last_size, 250);
    }

    /// Zero/absent values never clobber what real fields were already recorded.
    #[test]
    fn snapshot_apply_ignores_zero_price() {
        let core = StreamShared::default();
        core.apply_quote("AAPL", 337.67, 337.69, 10, 130, 1000);
        let quote = core.apply_snapshot("AAPL", 0.0, 0, 1001);
        assert_eq!(quote.bid, 337.67);
        assert_eq!(quote.ask, 337.69);
        assert_eq!(quote.last, 0.0);
    }
}
