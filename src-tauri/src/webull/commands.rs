// Paper Party — Webull Market Data Tauri command handlers.
//
// The ONLY surface the frontend sees for Webull. Credentials live in the backend
// environment (WEBULL_APP_KEY / WEBULL_APP_SECRET) and are consumed exclusively inside the
// client/stream code — they never cross into a command result or an event payload.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, State};

use super::client::{run_stream, StreamShared, WebullClient};
use super::models::{five_minute_bars_from_one_minute, AppBar, AppSnapshot, BarBootstrap, StreamSnapshot, StreamState};

pub struct WebullState {
    pub core: Arc<StreamShared>,
    pub loop_handle: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pub stream_running: Arc<AtomicBool>,
}

type HistoryResult = Result<BarBootstrap, String>;

struct HistoryFlight {
    result: Mutex<Option<(Instant, HistoryResult)>>,
    notify: tokio::sync::Notify,
}

static HISTORY_FLIGHTS: OnceLock<tokio::sync::Mutex<HashMap<String, Arc<HistoryFlight>>>> =
    OnceLock::new();
const HISTORY_RESULT_TTL: Duration = Duration::from_secs(90);

// ---------------------------------------------------------------------------
// Cooperative cancellation registry
// ---------------------------------------------------------------------------
//
// A Tauri command future cannot be dropped from JavaScript: `invoke()` resolving or
// rejecting is the only signal the frontend gets, and once it stops awaiting, the Rust
// task keeps running to completion. That is the leak this registry fixes.
//
// The frontend allocates a `requestId`, passes it with the request, and calls
// `webull_cancel_bars(requestId)` the moment it stops caring (its own stage budget
// elapsed, the symbol changed, the seed was superseded). The Rust side then checks the
// flag between pages and immediately before every rate-limit admission, so an abandoned
// 10,000-bar walk STOPS instead of paging to completion and consuming slots that current
// work needs.
//
// This is the smallest mechanism that is actually sound across IPC: it needs no changes to
// Tauri's task model, no abort channel plumbing through reqwest, and it degrades safely - if
// the frontend never cancels, behaviour is exactly as before.
static BARS_CANCELS: OnceLock<std::sync::Mutex<HashMap<u64, Arc<AtomicBool>>>> = OnceLock::new();

fn cancels() -> &'static std::sync::Mutex<HashMap<u64, Arc<AtomicBool>>> {
    BARS_CANCELS.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// Registers a request id and returns its flag. The flag starts CLEARED: registering is not
/// a request for cancellation.
fn register_cancel(request_id: u64) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    let mut map = cancels().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    map.insert(request_id, flag.clone());
    flag
}

/// Drops a request id once it is finished, so the registry cannot grow without bound.
fn release_cancel(request_id: u64) {
    let mut map = cancels().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    map.remove(&request_id);
    // Keep the map from accumulating across a long session with many symbol switches.
    if map.len() > 512 {
        let live: Vec<u64> = map.keys().copied().take(256).collect();
        for id in live {
            map.remove(&id);
        }
    }
}

/// Cancels an in-flight bars request. Returns true if a matching request was found.
///
/// Idempotent and safe to call for an id that already finished: the caller may time out
/// microseconds after the response landed, and that must not be reported as an error.
#[tauri::command]
pub fn webull_cancel_bars(request_id: u64) -> bool {
    let map = cancels().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match map.get(&request_id) {
        Some(flag) => {
            flag.store(true, Ordering::Release);
            // Wake the scheduler so a QUEUED waiter is released immediately rather than
            // holding its place until its turn comes around.
            super::bars_scheduler::scheduler().cancel(flag);
            true
        }
        None => false,
    }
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
#[allow(clippy::too_many_arguments)]
pub async fn webull_get_bars(
    _app: AppHandle,
    state: State<'_, WebullState>,
    symbol: String,
    start_iso: Option<String>,
    end_iso: Option<String>,
    limit: Option<usize>,
    request_class: Option<String>,
    request_id: Option<u64>,
) -> Result<BarBootstrap, String> {
    let _ = &state;
    let sym = normalize_symbol(&symbol);
    if sym.is_empty() {
        return Err("Symbol must not be empty.".to_string());
    }
    let parse_bound = |name: &str, value: Option<String>| -> Result<Option<i64>, String> {
        value
            .map(|raw| {
                chrono::DateTime::parse_from_rfc3339(&raw)
                    .map(|dt| dt.timestamp_millis())
                    .map_err(|_| format!("Invalid Webull {name} timestamp."))
            })
            .transpose()
    };
    let start_ms = parse_bound("start", start_iso)?;
    let end_ms = parse_bound("end", end_iso)?;
    let requested_limit = limit
        .unwrap_or(500)
        .clamp(1, WebullClient::WEBULL_HISTORY_MAX_COUNT);
    // React StrictMode can issue the same seed twice while the first invoke is still
    // running. Coalesce equivalent minute-bounded windows so duplicate callers share
    // one genuine provider walk instead of consuming the app-key rate limit twice.
    let key = format!(
        "{}:{}:{:?}:{:?}",
        sym,
        requested_limit,
        start_ms.map(|value| value.div_euclid(60_000)),
        end_ms.map(|value| value.div_euclid(60_000))
    );
    let flights = HISTORY_FLIGHTS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()));
    let (flight, leader) = {
        let mut map = flights.lock().await;
        map.retain(|_, flight| {
            flight
                .result
                .lock()
                .map(|result| {
                    result
                        .as_ref()
                        .map(|(completed, _)| completed.elapsed() <= HISTORY_RESULT_TTL)
                        .unwrap_or(true)
                })
                .unwrap_or(false)
        });
        if let Some(existing) = map.get(&key) {
            (existing.clone(), false)
        } else {
            let flight = Arc::new(HistoryFlight {
                result: Mutex::new(None),
                notify: tokio::sync::Notify::new(),
            });
            map.insert(key, flight.clone());
            (flight, true)
        }
    };

    // Classify the paint path. Anything the frontend cannot positively identify as
    // background work is treated as FastPaint (see `BarsRequestClass::parse`), because the
    // consequence of guessing wrong must never be "a real chart request gets queued behind a
    // ten-page backfill".
    let class = super::bars_scheduler::BarsRequestClass::parse(
        request_class.as_deref().unwrap_or("fast"),
    );
    let cancel = request_id.map(register_cancel);

    if !leader {
        // A follower shares the leader's single genuine provider walk. The wait is BOUNDED:
        // the previous implementation looped on `notified` forever, so a leader that was
        // cancelled, panicked, or wedged in the scheduler left every follower awaiting a
        // oneshot nobody would ever settle - one abandoned request could hang the UI
        // indefinitely.
        let deadline = Instant::now() + HISTORY_RESULT_TTL;
        loop {
            let notified = flight.notify.notified();
            if let Ok(result) = flight.result.lock() {
                if let Some((_, completed)) = result.as_ref() {
                    return completed.clone();
                }
            }
            // The leader has been running longer than a cached result is worth trusting.
            // Stop following it and do the work ourselves rather than waiting forever.
            if Instant::now() >= deadline {
                break;
            }
            if let Some(flag) = cancel.as_ref() {
                if flag.load(Ordering::Acquire) {
                    return Err("Webull bars request was superseded by newer work.".to_string());
                }
            }
            let _ = tokio::time::timeout(Duration::from_millis(250), notified).await;
        }
    }

    let context = super::client::BarsRequestContext {
        class,
        cancel: cancel.clone(),
    };
    let result = load_webull_bars(&sym, requested_limit, start_ms, end_ms, &context).await;
    if let Ok(mut stored) = flight.result.lock() {
        *stored = Some((Instant::now(), result.clone()));
    }
    flight.notify.notify_waiters();
    // The flight entry is only useful as a short-lived cache, and it holds no provider
    // resources, so it is left to TTL eviction. The CANCEL flag, however, is dropped now
    // that this request is definitively finished.
    if request_id.is_some() {
        release_cancel(request_id.unwrap_or_default());
    }
    result
}

async fn load_webull_bars(
    sym: &str,
    requested_limit: usize,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    context: &super::client::BarsRequestContext,
) -> HistoryResult {
    let client = WebullClient::from_env().map_err(|err| err.message())?;
    let raw = client
        .get_bars_paged(sym, requested_limit, start_ms, end_ms, context)
        .await
        .map_err(|err| err.message())?;
    let mut one_minute: Vec<AppBar> = raw.iter().filter_map(|bar| bar.to_app("1m")).collect();
    one_minute.sort_by_key(|bar| bar.timestamp);
    let five_minute = five_minute_bars_from_one_minute(&one_minute);
    // Daily bars are best-effort: an endpoint/entitlement that cannot serve the D1 series
    // leaves daily_bars empty — never invented. Classified as background enrichment so it
    // can never sit ahead of a chart paint in the shared scheduler queue, and skipped
    // entirely once the caller has given up so an abandoned request stops spending slots.
    let mut daily: Vec<super::models::AppBar> = if super::bars_scheduler::is_cancelled(
        &context.cancel,
    ) {
        Vec::new()
    } else {
        client
            .get_daily_bars_ctx(&sym, context)
            .await
            .map(|bars| bars.iter().filter_map(|bar| bar.to_app("D")).collect())
            .unwrap_or_default()
    };
    daily.sort_by_key(|bar| bar.timestamp);
    let first_1m = one_minute.first().map(|b| b.timestamp);
    let last_1m = one_minute.last().map(|b| b.timestamp);
    let first_d = daily.first().map(|b| b.timestamp);
    let last_d = daily.last().map(|b| b.timestamp);
    eprintln!(
        "[runtime] webull_get_bars {} 1m={} 5m={} D={} | 1m f/l={:?}/{:?} D f/l={:?}/{:?}",
        sym, one_minute.len(), five_minute.len(), daily.len(), first_1m, last_1m, first_d, last_d
    );
    Ok(BarBootstrap {
        symbol: sym.to_string(),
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
