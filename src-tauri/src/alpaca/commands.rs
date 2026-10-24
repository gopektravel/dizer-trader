// Paper Party — Alpaca Market Data Tauri command handlers.
//
// These commands are the ONLY surface the frontend sees for Alpaca. They never return
// credentials: secrets live in the backend environment (ALPACA_API_KEY / ALPACA_SECRET_KEY)
// and are consumed inside the client/stream code exclusively.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, State};

use super::aggregate::five_minute_bars_from_one_minute;
use super::client::AlpacaClient;
use super::models::{AppSnapshot, BarBootstrap, StreamSnapshot, StreamState};
use super::stream::{emit_state, run_stream, StreamCredentials, StreamShared};

pub struct AlpacaState {
    pub core: Arc<StreamShared>,
    pub loop_handle: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pub stream_running: Arc<std::sync::atomic::AtomicBool>,
}

impl Default for AlpacaState {
    fn default() -> Self {
        AlpacaState {
            core: Arc::new(StreamShared::new()),
            loop_handle: Mutex::new(None),
            stream_running: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }
}

fn normalize_symbol(symbol: &str) -> String {
    symbol.trim().to_uppercase()
}

fn utc_rfc3339(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default()
}

/// Starts (or restarts after a terminal error) the Alpaca websocket stream task. Exactly one
/// stream task may run at a time; a second connect while one is live is a no-op.
#[tauri::command]
pub async fn alpaca_connect(
    app: AppHandle,
    state: State<'_, AlpacaState>,
) -> Result<StreamSnapshot, String> {
    let client = match AlpacaClient::from_env() {
        Ok(client) => client,
        Err(err) => {
            state.core.set_state(StreamState::Error, Some(err.message()));
            emit_state(&app, &state.core);
            return Ok(state.core.snapshot());
        }
    };

    // A previous stream may still be winding down when this connect arrives (e.g. the dev
    // build remounts the provider via React.StrictMode: mount -> cleanup disconnect ->
    // mount again, all within one frame). Waiting for the old loop to exit on its own is
    // unreliable because it may be blocked mid-socket-read, so abort it and start a clean
    // loop. This also guarantees no two stream loops ever coexist.
    if state.stream_running.load(Ordering::Acquire) {
        if let Ok(mut handle_guard) = state.loop_handle.lock() {
            if let Some(handle) = handle_guard.take() {
                handle.abort();
            }
        }
        state.stream_running.store(false, Ordering::Release);
        state.core.subscriptions_dirty.store(false, Ordering::Relaxed);
    }

    let feed = client.feed.clone();
    let stream_url = std::env::var("ALPACA_STREAM_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("wss://stream.data.alpaca.markets/v2/{feed}"));

    state.core.shutdown.store(false, Ordering::Release);
    state.core.configure(feed, stream_url);

    let credentials = StreamCredentials {
        key_id: client.credentials.key_id.clone(),
        secret_key: client.credentials.secret_key.clone(),
    };
    state.stream_running.store(true, Ordering::Release);
    let core = state.core.clone();
    let running = state.stream_running.clone();
    let handle = tauri::async_runtime::spawn(async move {
        run_stream(app.clone(), core, credentials).await;
        running.store(false, Ordering::Release);
    });
    *state
        .loop_handle
        .lock()
        .map_err(|_| "Alpaca backend state lock poisoned.".to_string())? = Some(handle);

    Ok(state.core.snapshot())
}

/// Signals the stream task to stop. The task shuts down within its next control tick.
#[tauri::command]
pub async fn alpaca_disconnect(
    app: AppHandle,
    state: State<'_, AlpacaState>,
) -> Result<StreamSnapshot, String> {
    state.core.shutdown.store(true, Ordering::Release);
    state.core.set_state(StreamState::Disconnected, None);
    emit_state(&app, &state.core);
    Ok(state.core.snapshot())
}

/// Current stream snapshot without network calls.
#[tauri::command]
pub fn alpaca_state(state: State<'_, AlpacaState>) -> Result<StreamSnapshot, String> {
    Ok(state.core.snapshot())
}

/// Requests quotes + trades + 1m bars for a symbol. Deduplicated server-side; safe to call
/// multiple times for the same symbol. State is emitted so the UI's subscription list updates.
#[tauri::command]
pub async fn alpaca_subscribe(
    app: AppHandle,
    state: State<'_, AlpacaState>,
    symbol: String,
) -> Result<StreamSnapshot, String> {
    let sym = normalize_symbol(&symbol);
    let changed = {
        let mut inner = state.core.lock();
        if inner.subscribed.insert(sym.clone()) {
            inner.warning_message = None;
            true
        } else {
            false
        }
    };
    if changed {
        state.core.subscriptions_dirty.store(true, Ordering::Release);
        emit_state(&app, &state.core);
    }
    Ok(state.core.snapshot())
}

#[tauri::command]
pub async fn alpaca_unsubscribe(
    app: AppHandle,
    state: State<'_, AlpacaState>,
    symbol: String,
) -> Result<StreamSnapshot, String> {
    let sym = normalize_symbol(&symbol);
    let changed = state.core.lock().subscribed.remove(&sym);
    if changed {
        state.core.subscriptions_dirty.store(true, Ordering::Release);
        emit_state(&app, &state.core);
    }
    Ok(state.core.snapshot())
}

/// Historical bootstrap: fetches the requested 1-minute range (or the legacy recent window)
/// and deterministically aggregates the 5-minute series from the SAME real 1-minute data.
/// The frontend evaluates actual coverage; this command never fills missing provider bars.
#[tauri::command]
pub async fn alpaca_get_bars(
    state: State<'_, AlpacaState>,
    symbol: String,
    start_iso: Option<String>,
    end_iso: Option<String>,
    limit: Option<u32>,
) -> Result<BarBootstrap, String> {
    let _ = &state;
    let client = AlpacaClient::from_env().map_err(|err| err.message())?;
    let sym = normalize_symbol(&symbol);
    if sym.is_empty() {
        return Err("Symbol must not be empty.".to_string());
    }

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let default_start = utc_rfc3339(now_ms - 48 * 3600 * 1000);
    let start_iso = start_iso.unwrap_or(default_start);
    let end_iso = end_iso.unwrap_or_else(|| utc_rfc3339(now_ms));
    let one_minute_limit = limit.unwrap_or(1_000).clamp(1, 10_000);

    let rest_bars = client
        .get_bars(&sym, "1Min", &start_iso, &end_iso, one_minute_limit)
        .await
        .map_err(|err| err.message())?;

    let one_minute_bars: Vec<super::models::AppBar> = rest_bars
        .iter()
        .filter_map(|bar| bar.to_app(&sym, "1m"))
        .collect();
    let five_minute_bars = five_minute_bars_from_one_minute(&one_minute_bars);

    // Daily REST history for real long-term DAILY-chart context (best-effort; a plan/feed
    // that cannot supply it leaves daily_bars empty — never invented).
    let start_daily = utc_rfc3339(now_ms - 365 * 24 * 3600 * 1000);
    let daily_bars: Vec<super::models::AppBar> = client
        .get_bars(&sym, "1Day", &start_daily, &end_iso, 365)
        .await
        .map(|bars| bars.iter().filter_map(|bar| bar.to_app(&sym, "D")).collect())
        .unwrap_or_default();

    let first_1m = one_minute_bars.first().map(|b| b.timestamp);
    let last_1m = one_minute_bars.last().map(|b| b.timestamp);
    let first_d = daily_bars.first().map(|b| b.timestamp);
    let last_d = daily_bars.last().map(|b| b.timestamp);
    eprintln!(
        "[runtime] alpaca_get_bars {} 1m={} 5m={} D={} | 1m f/l={:?}/{:?} D f/l={:?}/{:?}",
        sym,
        one_minute_bars.len(),
        five_minute_bars.len(),
        daily_bars.len(),
        first_1m,
        last_1m,
        first_d,
        last_d
    );

    Ok(BarBootstrap {
        symbol: sym,
        one_minute_bars,
        five_minute_bars,
        daily_bars,
    })
}

/// Latest quote / trade / minute / daily bars for one symbol — the source of the Level 1
/// day stats (open, high, low, volume, previous close) on the free IEX plan.
#[tauri::command]
pub async fn alpaca_get_snapshot(
    state: State<'_, AlpacaState>,
    symbol: String,
) -> Result<AppSnapshot, String> {
    let _ = &state;
    let client = AlpacaClient::from_env().map_err(|err| err.message())?;
    let sym = normalize_symbol(&symbol);
    if sym.is_empty() {
        return Err("Symbol must not be empty.".to_string());
    }
    let feed = client.feed.clone();
    let response = client
        .get_snapshot(&sym)
        .await
        .map_err(|err| err.message())?;

    Ok(AppSnapshot {
        symbol: sym.clone(),
        last_trade_price: response.latest_trade.as_ref().map(|t| t.price),
        last_trade_time_ms: response
            .latest_trade
            .as_ref()
            .and_then(|t| super::models::parse_rfc3339_ms(&t.timestamp)),
        last_trade_size: response.latest_trade.as_ref().map(|t| t.size),
        last_quote: response.latest_quote.as_ref().and_then(|q| q.to_app(&feed)),
        minute_bar: response
            .minute_bar
            .as_ref()
            .and_then(|b| b.to_app(&sym, "1m")),
        daily_bar: response.daily_bar.as_ref().and_then(|b| b.to_app(&sym, "D")),
        prev_daily_bar: response
            .prev_daily_bar
            .as_ref()
            .and_then(|b| b.to_app(&sym, "D")),
    })
}
