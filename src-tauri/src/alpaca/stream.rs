// Paper Party â€” Alpaca WebSocket streaming engine (trades / quotes / minute bars).
//
// Connection lifecycle:
//   connect -> auth -> subscribe -> stream -> (reconnect with bounded exponential backoff)
// The loop owns the socket; commands only flip shared flags (shutdown / "subscriptions are
// dirty") and mutate the desired symbol set. The loop reconciles the server-side set by diff
// on every signal, so there is never a second concurrent stream task from this app, and
// resubscriptions after drops are automatic.
//
// Security: credentials are sent to Alpaca only in the documented auth message (or the
// opening handshake headers) and are never logged, emitted, or returned to the UI.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;

use super::aggregate::Aggregator;
use super::models::{
    RawMinuteBar, RawQuote, RawTrade, STALE_AFTER_MS, StreamSnapshot, StreamState,
};

type WsStream = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

const CONNECT_TIMEOUT_SECS: u64 = 15;
const AUTH_TIMEOUT_SECS: u64 = 12;
const PING_SECS: u64 = 15;
const BASE_BACKOFF_MS: u64 = 500;
const MAX_BACKOFF_MS: u64 = 30_000;

#[derive(Clone)]
pub struct StreamCredentials {
    pub key_id: String,
    pub secret_key: String,
}

pub struct StreamInner {
    pub state: StreamState,
    pub feed: String,
    pub stream_url: String,
    pub subscribed: HashSet<String>,
    pub last_sent: HashSet<String>,
    pub last_activity_ms: Option<i64>,
    pub connected_at_ms: Option<i64>,
    pub error_message: Option<String>,
    pub warning_message: Option<String>,
}

pub struct StreamShared {
    pub inner: Arc<Mutex<StreamInner>>,
    pub shutdown: Arc<AtomicBool>,
    pub subscriptions_dirty: Arc<AtomicBool>,
}

impl StreamShared {
    pub fn new() -> Self {
        StreamShared {
            inner: Arc::new(Mutex::new(StreamInner {
                state: StreamState::Disconnected,
                feed: "iex".to_string(),
                stream_url: "wss://stream.data.alpaca.markets/v2/iex".to_string(),
                subscribed: HashSet::new(),
                last_sent: HashSet::new(),
                last_activity_ms: None,
                connected_at_ms: None,
                error_message: None,
                warning_message: None,
            })),
            shutdown: Arc::new(AtomicBool::new(false)),
            subscriptions_dirty: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn lock(&self) -> MutexGuard<'_, StreamInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn configure(&self, feed: String, stream_url: String) {
        let mut inner = self.lock();
        inner.feed = feed;
        inner.stream_url = stream_url;
        inner.error_message = None;
        inner.warning_message = None;
        inner.state = StreamState::Disconnected;
    }

    pub fn touch(&self) {
        let now = now_ms();
        self.lock().last_activity_ms = Some(now);
    }

    pub fn on_connected(&self) {
        let now = now_ms();
        let mut inner = self.lock();
        inner.state = StreamState::Connected;
        inner.connected_at_ms = Some(now);
        inner.error_message = None;
        inner.warning_message = None;
        inner.last_activity_ms = Some(now);
    }

    pub fn on_disconnected(&self) {
        let mut inner = self.lock();
        inner.state = StreamState::Disconnected;
        inner.connected_at_ms = None;
        inner.last_activity_ms = None;
        inner.last_sent.clear();
    }

    pub fn set_state(&self, state: StreamState, error_message: Option<String>) {
        let mut inner = self.lock();
        if state == StreamState::Disconnected {
            inner.connected_at_ms = None;
        }
        inner.state = state;
        if error_message.is_some() {
            inner.error_message = error_message;
        }
    }

    pub fn warn(&self, message: String) {
        self.lock().warning_message = Some(message);
    }

    pub fn snapshot(&self) -> StreamSnapshot {
        let inner = self.lock();
        let mut subscribed_symbols: Vec<String> = inner.subscribed.iter().cloned().collect();
        subscribed_symbols.sort();
        StreamSnapshot {
            state: inner.state.clone(),
            feed: inner.feed.clone(),
            subscribed_symbols,
            connected_at_ms: inner.connected_at_ms,
            last_activity_ms: inner.last_activity_ms,
            error_message: inner.error_message.clone(),
            warning_message: inner.warning_message.clone(),
            session_phase: super::models::session_phase(now_ms()),
            stale_after_ms: STALE_AFTER_MS,
        }
    }
}

impl Default for StreamShared {
    fn default() -> Self {
        StreamShared::new()
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn emit_state(app: &AppHandle, shared: &StreamShared) {
    let snapshot = shared.snapshot();
    let _ = app.emit("alpaca:state", snapshot);
}

/// Connects, authenticates, subscribes, and streams until shutdown or a terminal error.
/// Bounded exponential backoff between attempts; never two concurrent loops.
pub async fn run_stream(app: AppHandle, shared: Arc<StreamShared>, credentials: StreamCredentials) {
    let mut backoff_ms: u64 = BASE_BACKOFF_MS;

    loop {
if shared.shutdown.load(Ordering::Acquire) {
                            shared.on_disconnected();
                            emit_state(&app, &shared);
                            return;
        }

        let url = shared.lock().stream_url.clone();
        shared.set_state(StreamState::Connecting, None);
        emit_state(&app, &shared);

        let ws = match try_connect(&url).await {
            Ok(ws) => ws,
            Err(err) => {
                shared.set_state(StreamState::Reconnecting, Some(err));
                emit_state(&app, &shared);
                if !sleep_or_shutdown(&shared, backoff_ms).await {
                    shared.on_disconnected();
                    emit_state(&app, &shared);
                    return;
                }
                backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                continue;
            }
        };

        let (mut sink, mut read) = ws.split();

// ---- authenticate (message form; must happen within ~10s of opening) ----
        let auth = auth_message(&credentials.key_id, &credentials.secret_key);
        if sink.send(Message::Text(auth.into())).await.is_err() {
            shared.set_state(StreamState::Reconnecting, Some("failed to send auth message".to_string()));
            emit_state(&app, &shared);
            continue;
        }

        let auth_flow = tokio::time::timeout(Duration::from_secs(AUTH_TIMEOUT_SECS), wait_for_auth(&mut read)).await;
        match auth_flow {
            Ok(Ok(AuthResult::Success)) => {}
            Ok(Err(AuthFailure::Rejected { code, message })) => {
                let terminal = matches!(code, 402 | 403 | 406 | 409);
                shared.set_state(
                    StreamState::Error,
                    Some(format!("Alpaca authentication rejected: ({code}) {message}")),
                );
                emit_state(&app, &shared);
                if terminal {
                    return;
                }
                if !sleep_or_shutdown(&shared, backoff_ms).await {
                    shared.on_disconnected();
                    emit_state(&app, &shared);
                    return;
                }
                backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                continue;
            }
            Err(_) | Ok(Err(AuthFailure::Io)) => {
                shared.set_state(
                    StreamState::Reconnecting,
                    Some("authentication timed out or the connection dropped".to_string()),
                );
                emit_state(&app, &shared);
                if !sleep_or_shutdown(&shared, backoff_ms).await {
                    shared.on_disconnected();
                    emit_state(&app, &shared);
                    return;
                }
                backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                continue;
            }
        }

                    shared.on_connected();
                    backoff_ms = BASE_BACKOFF_MS;
                    emit_state(&app, &shared);

        shared.lock().last_sent.clear();
        if let Err(err) = reconcile_subscriptions(&mut sink, &shared).await {
            shared.set_state(StreamState::Reconnecting, Some(err));
            emit_state(&app, &shared);
            continue;
        }

        let mut aggregators: HashMap<String, Aggregator> = HashMap::new();
        let mut control = tokio::time::interval(Duration::from_millis(500));
        control.tick().await;
        let mut ping = tokio::time::interval(Duration::from_secs(PING_SECS));
        ping.tick().await;

        // ---- stream loop ----
        loop {
            tokio::select! {
_ = control.tick() => {
                    if shared.shutdown.load(Ordering::Acquire) {
                        shared.on_disconnected();
                        emit_state(&app, &shared);
                        return;
                    }
                    if shared.subscriptions_dirty.swap(false, Ordering::Relaxed) {
                        if let Err(err) = reconcile_subscriptions(&mut sink, &shared).await {
                            shared.set_state(StreamState::Reconnecting, Some(err));
                            emit_state(&app, &shared);
                            break;
                        }
                        emit_state(&app, &shared);
                    }
                }
                _ = ping.tick() => {
                    if sink.send(Message::Ping(tokio_tungstenite::tungstenite::Bytes::new())).await.is_err() {
                        shared.set_state(StreamState::Reconnecting, Some("connection stalled (ping send failed)".to_string()));
                        emit_state(&app, &shared);
                        break;
                    }
                }
                incoming = read.next() => {
                    match incoming {
                        Some(Ok(msg)) => match process_message(&app, &shared, msg, &mut sink, &mut aggregators).await {
                            Flow::Continue => {}
                            Flow::Retry => break,
                            Flow::Fatal => {
                                emit_state(&app, &shared);
                                return;
                            }
                        },
                        Some(Err(err)) => {
                            shared.set_state(StreamState::Reconnecting, Some(format!("stream error: {err}")));
                            emit_state(&app, &shared);
                            break;
                        }
                        None => {
                            shared.set_state(StreamState::Reconnecting, Some("stream closed unexpectedly".to_string()));
                            emit_state(&app, &shared);
                            break;
                        }
                    }
                }
            }
        }
        // End of inner stream loop => outer loop reconnects with backoff (unless shutdown).
    }
}

enum Flow {
    Continue,
    Retry,
    Fatal,
}

enum AuthResult {
    Success,
}

enum AuthFailure {
    Rejected { code: u64, message: String },
    Io,
}

async fn try_connect(url: &str) -> Result<WsStream, String> {
    tokio::time::timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS), tokio_tungstenite::connect_async(url))
        .await
        .map_err(|_| format!("WebSocket connect timed out after {CONNECT_TIMEOUT_SECS}s: {url}"))?
        .map(|(ws, _)| ws)
        .map_err(|err| format!("WebSocket connect failed: {err}"))
}

async fn wait_for_auth<S>(read: &mut S) -> Result<AuthResult, AuthFailure>
where
    S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    loop {
        match read.next().await {
            Some(Ok(Message::Text(text))) => match scan_control(&text) {
                Some(true) => return Ok(AuthResult::Success),
                Some(false) => return Err(AuthFailure::Rejected {
                    code: 0,
                    message: "authentication response was not success".to_string(),
                }),
                None => continue,
            },
            Some(Ok(Message::Binary(raw))) => match std::str::from_utf8(&raw) {
                Ok(text) => match scan_control(text) {
                    Some(true) => return Ok(AuthResult::Success),
                    Some(false) => continue,
                    None => continue,
                },
                Err(_) => continue,
            },
            Some(Ok(_)) => continue,
            Some(Err(_err)) => return Err(AuthFailure::Io),
            None => return Err(AuthFailure::Io),
        }
    }
}

/// Scans a control payload for an explicit `success` / `error` marker.
/// Returns Some(true) on success, Some(false) on a server error item, None otherwise.
fn scan_control(payload: &str) -> Option<bool> {
    let parsed: Vec<serde_json::Value> = serde_json::from_str(payload).ok()?;
    for item in parsed {
        let marker = item.get("T").and_then(|t| t.as_str());
        match marker {
            Some("success") => return Some(true),
            Some("error") => return Some(false),
            _ => {}
        }
    }
    None
}

async fn process_message(
    app: &AppHandle,
    shared: &StreamShared,
    msg: Message,
    sink: &mut futures_util::stream::SplitSink<WsStream, Message>,
    aggregators: &mut HashMap<String, Aggregator>,
) -> Flow {
    match msg {
        Message::Text(text) => process_payload(app, shared, text.as_bytes(), sink, aggregators).await,
        Message::Binary(raw) => match std::str::from_utf8(&raw) {
            Ok(text) => process_payload(app, shared, text.as_bytes(), sink, aggregators).await,
            Err(_) => Flow::Continue,
        },
        Message::Ping(payload) => {
            let _ = sink.send(Message::Pong(payload)).await;
            Flow::Continue
        }
        Message::Pong(_) => {
            shared.touch();
            Flow::Continue
        }
        Message::Close(_) => {
            shared.set_state(StreamState::Reconnecting, Some("connection closed by server".to_string()));
            Flow::Retry
        }
        _ => Flow::Continue,
    }
}

async fn process_payload(
    app: &AppHandle,
    shared: &StreamShared,
    bytes: &[u8],
    _sink: &mut futures_util::stream::SplitSink<WsStream, Message>,
    aggregators: &mut HashMap<String, Aggregator>,
) -> Flow {
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => return Flow::Continue,
    };
    let items: Vec<serde_json::Value> = match serde_json::from_str(text) {
        Ok(parsed) => parsed,
        // Malformed/interleaved payload: never crash the loop; drop and keep reading.
        Err(err) => {
            eprintln!("[alpaca] dropped malformed stream payload: {err}");
            return Flow::Continue;
        }
    };

    let feed = shared.lock().feed.clone();

    for item in &items {
        let marker = item.get("T").and_then(|t| t.as_str()).unwrap_or_default();
        match marker {
            "success" => shared.touch(),
            "subscription" => {
                // Server confirmation: update the "installed" set from the confirmation so
                // future diffs never resend what the server already has.
                let mut installed: HashSet<String> = HashSet::new();
                for key in ["trades", "quotes", "bars"] {
                    if let Some(list) = item.get(key).and_then(|v| v.as_array()) {
                        for sym in list {
                            if let Some(s) = sym.as_str() {
                                installed.insert(s.to_string());
                            }
                        }
                    }
                }
                shared.lock().last_sent = installed;
                shared.touch();
            }
            "error" => {
                shared.touch();
                let code = item.get("code").and_then(|c| c.as_u64()).unwrap_or(0);
                let message = item
                    .get("msg")
                    .and_then(|m| m.as_str())
                    .unwrap_or("stream error")
                    .to_string();
                match code {
                    402 | 406 | 409 | 410 => {
                        shared.set_state(
                            StreamState::Error,
                            Some(format!("Alpaca stream error ({code}): {message}")),
                        );
                        return Flow::Fatal;
                    }
                    405 => {
                        shared.warn(format!("Alpaca symbol limit (405): {message}"));
                        emit_state(app, shared);
                        return Flow::Continue;
                    }
                    _ => {
                        eprintln!("[alpaca] non-fatal stream error ({code}): {message}");
                        return Flow::Continue;
                    }
                }
            }
            "q" => {
                if let Ok(raw) = serde_json::from_value::<RawQuote>(item.clone()) {
                    if let Some(quote) = raw.to_app(&feed) {
                        shared.touch();
                        let _ = app.emit("alpaca:quote", quote);
                    }
                }
            }
            "t" => {
                if let Ok(raw) = serde_json::from_value::<RawTrade>(item.clone()) {
                    if let Some(trade) = raw.to_app(&feed) {
                        shared.touch();
                        let _ = app.emit("alpaca:trade", trade);
                    }
                }
            }
            "b" | "u" => {
                if let Ok(raw) = serde_json::from_value::<RawMinuteBar>(item.clone()) {
                    let symbol = if raw.symbol.is_empty() { "?" } else { &raw.symbol };
                    let bar = match raw.to_app(symbol, "1m") {
                        Some(bar) => bar,
                        None => continue,
                    };
                    shared.touch();
                    let _ = app.emit("alpaca:bar", bar.clone());
                    // Updated bars ("u") carry late-trade corrections for an already-emitted
                    // minute; they must NOT be re-aggregated into the 5m bucket.
                    if marker == "b" {
                        let agg = aggregators.entry(bar.symbol.clone()).or_default();
                        if let Some(completed_5m) = agg.feed(&bar) {
                            let _ = app.emit("alpaca:bar", completed_5m);
                        }
                    }
                }
            }
            _ => { /* unknown message type: ignore */ }
        }
    }
    Flow::Continue
}

async fn reconcile_subscriptions(
    sink: &mut futures_util::stream::SplitSink<WsStream, Message>,
    shared: &StreamShared,
) -> Result<(), String> {
    let (to_add, to_remove) = {
        let mut inner = shared.lock();
        let desired: HashSet<String> = inner.subscribed.iter().cloned().collect();
        let to_add: Vec<String> = desired.difference(&inner.last_sent).cloned().collect();
        let to_remove: Vec<String> = inner.last_sent.difference(&desired).cloned().collect();
        inner.last_sent = desired;
        (to_add, to_remove)
    };

    if !to_add.is_empty() {
        sink.send(Message::Text(subscribe_message(&to_add).into())).await.map_err(|e| e.to_string())?;
    }
    if !to_remove.is_empty() {
        sink.send(Message::Text(unsubscribe_message(&to_remove).into())).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The auth handshake frame, built in ONE place so the probe and the stream never drift.
pub fn auth_message(key_id: &str, secret_key: &str) -> String {
    json!({ "action": "auth", "key": key_id, "secret": secret_key }).to_string()
}

/// Subscribe command sent to the server (pub so probes share the exact production wire).
pub fn subscribe_message(symbols: &[String]) -> String {
    message_for_action("subscribe", symbols)
}

/// Unsubscribe command sent to the server (pub so probes share the exact production wire).
pub fn unsubscribe_message(symbols: &[String]) -> String {
    message_for_action("unsubscribe", symbols)
}

fn message_for_action(action: &str, symbols: &[String]) -> String {
    let mut sorted = symbols.to_vec();
    sorted.sort();
    json!({
        "action": action,
        "trades": sorted,
        "quotes": sorted,
        "bars": sorted,
    })
    .to_string()
}

/// Backoff-aware sleeping; returns true when the full delay elapsed, false if shutdown hit.
async fn sleep_or_shutdown(shared: &StreamShared, millis: u64) -> bool {
    let mut elapsed: u64 = 0;
    while elapsed < millis {
        if shared.shutdown.load(Ordering::Acquire) {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        elapsed += 50;
    }
    !shared.shutdown.load(Ordering::Acquire)
}
