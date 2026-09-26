// Paper Party — Webull Market Data Tauri command handlers.
//
// The ONLY surface the frontend sees for Webull. Credentials live in the backend
// environment (WEBULL_APP_KEY / WEBULL_APP_SECRET) and are consumed exclusively inside the
// client/stream code — they never cross into a command result or an event payload.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, State};

use super::client::{run_stream, StreamShared, WebullClient};
use super::models::{five_minute_bars_from_one_minute, AppBar, AppSnapshot, BarBootstrap, StreamSnapshot, StreamState};

pub struct WebullState {
    pub core: Arc<StreamShared>,
    pub loop_handle: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pub stream_running: Arc<AtomicBool>,
}

impl Default for WebullState {
    fn default() -> Self {
        WebullState {
            core: Arc::new(StreamShared::default()),
            loop_handle: Mutex::new(None),
            stream_running: Arc::new(AtomicBool::new(false)),
        }
    }
}

fn normalize_symbol(symbol: &str) -> String {
    symbol.trim().to_uppercase()
}

fn emit_state(app: &AppHandle, core: &Arc<StreamShared>) {
    let _ = app.emit("webull:state", core.snapshot());
}

/// Starts (or restarts) the Webull streaming task. Exactly one task may run at a time; a
/// second connect while one is live aborts the old loop first (React.StrictMode remounts).
#[tauri::command]
pub async fn webull_connect(
    app: AppHandle,
    state: State<'_, WebullState>,
) -> Result<StreamSnapshot, String> {
    let client = match WebullClient::from_env() {
        Ok(client) => client,
        Err(err) => {
            state.core.set_state(StreamState::Error, Some(err.message()));
            emit_state(&app, &state.core);
            return Ok(state.core.snapshot());
        }
    };

    if state.stream_running.load(Ordering::Acquire) {
        if let Ok(mut handle_guard) = state.loop_handle.lock() {
            if let Some(handle) = handle_guard.take() {
                handle.abort();
            }
        }
        state.stream_running.store(false, Ordering::Release);
        state.core.subscriptions_dirty.store(false, Ordering::Relaxed);
    }

    state.core.shutdown.store(false, Ordering::Release);
    state.core.configure(client.feed.clone());

    state.stream_running.store(true, Ordering::Release);
    let core = state.core.clone();
    let running = state.stream_running.clone();
    let handle = tauri::async_runtime::spawn(async move {
        run_stream(app.clone(), core, client).await;
        running.store(false, Ordering::Release);
    });
    *state
        .loop_handle
        .lock()
        .map_err(|_| "Webull backend state lock poisoned.".to_string())? = Some(handle);

    Ok(state.core.snapshot())
}

/// Signals the stream task to stop.
#[tauri::command]
pub async fn webull_disconnect(
    app: AppHandle,
    state: State<'_, WebullState>,
) -> Result<StreamSnapshot, String> {
    state.core.shutdown.store(true, Ordering::Release);
    state.core.set_state(StreamState::Disconnected, None);
    emit_state(&app, &state.core);
    Ok(state.core.snapshot())
}

/// Current stream snapshot without network calls.
#[tauri::command]
pub fn webull_state(state: State<'_, WebullState>) -> Result<StreamSnapshot, String> {
    Ok(state.core.snapshot())
}

#[tauri::command]
pub async fn webull_subscribe(
    app: AppHandle,
    state: State<'_, WebullState>,
    symbol: String,
) -> Result<StreamSnapshot, String> {
    let sym = normalize_symbol(&symbol);
    if !sym.is_empty() && state.core.subscribe(&sym) {
        emit_state(&app, &state.core);
    }
    Ok(state.core.snapshot())
}

#[tauri::command]
pub async fn webull_unsubscribe(
    app: AppHandle,
    state: State<'_, WebullState>,
    symbol: String,
) -> Result<StreamSnapshot, String> {
    let sym = normalize_symbol(&symbol);
    if state.core.remove(&sym) {
        emit_state(&app, &state.core);
        // Best-effort server-side unsubscribe so the broker stops pushing this symbol.
        if let (Some(session_id), Ok(client)) = (state.core.session_id(), WebullClient::from_env()) {
            let symbols = vec![sym];
            tauri::async_runtime::spawn(async move {
                let _ = client.http_unsubscribe(&session_id, &symbols).await;
            });
        }
    }
    Ok(state.core.snapshot())
}

/// Historical bootstrap: most recent 1-minute bars plus 5-minute bars aggregated from the
/// same payload. Requests are read-only; no trading surface exists here.
#[tauri::command]
pub async fn webull_get_bars(
    _app: AppHandle,
    state: State<'_, WebullState>,
    symbol: String,
) -> Result<BarBootstrap, String> {
    let _ = &state;
    let client = WebullClient::from_env().map_err(|err| err.message())?;
    let sym = normalize_symbol(&symbol);
    if sym.is_empty() {
        return Err("Symbol must not be empty.".to_string());
    }
    let raw = client.get_bars(&sym).await.map_err(|err| err.message())?;
    let one_minute: Vec<AppBar> = raw.iter().filter_map(|bar| bar.to_app("1m")).collect();
    let five_minute = five_minute_bars_from_one_minute(&one_minute);
    // Daily bars are best-effort: an endpoint/entitlement that cannot serve the D1 series
    // leaves daily_bars empty — never invented.
    let daily: Vec<super::models::AppBar> = client
        .get_daily_bars(&sym)
        .await
        .map(|bars| bars.iter().filter_map(|bar| bar.to_app("D")).collect())
        .unwrap_or_default();
    let first_1m = one_minute.first().map(|b| b.timestamp);
    let last_1m = one_minute.last().map(|b| b.timestamp);
    let first_d = daily.first().map(|b| b.timestamp);
    let last_d = daily.last().map(|b| b.timestamp);
    eprintln!(
        "[runtime] webull_get_bars {} 1m={} 5m={} D={} | 1m f/l={:?}/{:?} D f/l={:?}/{:?}",
        sym, one_minute.len(), five_minute.len(), daily.len(), first_1m, last_1m, first_d, last_d
    );
    Ok(BarBootstrap {
        symbol: sym,
        one_minute_bars: one_minute,
        five_minute_bars: five_minute,
        daily_bars: daily,
    })
}

/// Level 1 day context for one symbol (open/high/low/prev-close/volume/change).
#[tauri::command]
pub async fn webull_get_snapshot(
    _app: AppHandle,
    state: State<'_, WebullState>,
    symbol: String,
) -> Result<Option<AppSnapshot>, String> {
    let _ = &state;
    let client = WebullClient::from_env().map_err(|err| err.message())?;
    let sym = normalize_symbol(&symbol);
    if sym.is_empty() {
        return Err("Symbol must not be empty.".to_string());
    }
    let raw = client.get_snapshot(&sym).await.map_err(|err| err.message())?;
    Ok(raw.map(|snapshot| snapshot.to_app()))
}
