use crate::moomoo::client::{BarChannels, Client};
use crate::moomoo::models::*;
use crate::moomoo::opend;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::State;

pub struct MoomooState(pub Arc<Client>);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoSymbolArgs {
    pub symbol: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoBarsArgs {
    pub symbol: String,
    pub start_iso: Option<String>,
    pub end_iso: Option<String>,
    pub limit: Option<usize>,
    /// Optional channel filter to avoid fetching unconsumed channels (e.g. `["1m"]`).
    /// If omitted, all channels are fetched (backward compatible).
    pub timeframes: Option<Vec<String>>,
}

/// Pure channel resolution from a requested-timeframe filter, extracted from
/// [`moomoo_get_bars`] so the mapping is testable without a live gateway.
///
/// An absent or empty filter means "everything", so no existing caller can silently lose a
/// channel. Any combination that includes `5m` keeps the full bootstrap, because nothing in
/// the app reads a partially-filtered native-5m bootstrap.
fn resolve_bar_channels(timeframes: Option<&Vec<String>>) -> BarChannels {
    let wants = |tf: &str| match timeframes {
        None => true,
        Some(list) => list.is_empty() || list.iter().any(|t| t.trim() == tf),
    };
    match (wants("1m"), wants("5m"), wants("D")) {
        (true, true, true) => BarChannels::All,
        (true, false, false) => BarChannels::OneMinuteOnly,
        (false, false, true) => BarChannels::DailyOnly,
        (true, false, true) => BarChannels::OneMinuteAndDaily,
        // Any combination that includes 5m keeps the full bootstrap, and an empty/unknown
        // filter falls back to everything, so no existing caller can silently lose a channel.
        (true, true, false) => BarChannels::All,
        (false, true, true) => BarChannels::All,
        (false, true, false) => BarChannels::All,
        (false, false, false) => BarChannels::All,
    }
}

#[cfg(test)]
mod bar_channel_resolution_tests {
    use super::*;

    fn channels_for(filter: Option<&[&str]>) -> BarChannels {
        let owned: Option<Vec<String>> = filter.map(|list| list.iter().map(|s| s.to_string()).collect());
        resolve_bar_channels(owned.as_ref())
    }

    /// The frontend sends `timeframes: ["1m"]` for the intraday fast/deep seed. Measured live:
    /// BEFORE `AAPL -> 1m=2880 5m=780 D=689 (3869ms)`, AFTER `AAPL -> 1m=2880 5m=0 D=0
    /// (3536ms)`. This is the filter that stopped paying for the unconsumed channels.
    #[test]
    fn an_intraday_filter_requests_the_1m_channel_only() {
        let channels = channels_for(Some(&["1m"]));
        assert!(channels.wants_1m());
        assert!(!channels.wants_5m());
        assert!(!channels.wants_daily());
        assert_eq!(channels.as_str(), "1m");
    }

    /// The frontend sends `timeframes: ["D"]` for the daily seed. Measured live:
    /// BEFORE `AAPL -> 1m=600 5m=780 D=689 (23189ms)` (it re-paged the whole 1m window and
    /// discarded it), AFTER `AAPL -> 1m=0 5m=0 D=689 (282ms)`.
    #[test]
    fn a_daily_filter_requests_the_daily_channel_only() {
        let channels = channels_for(Some(&["D"]));
        assert!(!channels.wants_1m());
        assert!(!channels.wants_5m());
        assert!(channels.wants_daily());
        assert_eq!(channels.as_str(), "D");
    }

    /// An explicit 5m request must keep the full bootstrap - the channel stays reachable.
    #[test]
    fn an_explicit_5m_filter_keeps_the_full_bootstrap() {
        assert_eq!(channels_for(Some(&["5m"])).as_str(), "all");
        assert_eq!(channels_for(Some(&["1m", "5m", "D"])).as_str(), "all");
    }

    /// Backward compatibility: no filter, or an empty/unknown one, must never lose a channel.
    #[test]
    fn an_absent_or_unrecognised_filter_requests_everything() {
        assert_eq!(channels_for(None).as_str(), "all");
        assert_eq!(channels_for(Some(&[])).as_str(), "all");
        assert_eq!(channels_for(Some(&["1h"])).as_str(), "all");
        assert_eq!(channels_for(Some(&[" 1m "])).as_str(), "1m", "surrounding spaces are trimmed");
    }

    /// Whitespace tolerance and the 1m+D combination the frontend may send together.
    #[test]
    fn combined_and_padded_filters_resolve_correctly() {
        assert_eq!(channels_for(Some(&["1m", "D"])).as_str(), "1m+D");
        assert_eq!(channels_for(Some(&[" D ", " 1m"])).as_str(), "1m+D");
    }
}

#[tauri::command]
pub async fn moomoo_connect(state: State<'_, MoomooState>) -> Result<MoomooStreamSnapshot, String> {
    state.0.connect().await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoOpenDPathArgs {
    pub path: String,
}

/// Current OpenD gateway lifecycle (state + resolved exe path + detail). Lets the UI
/// render `OPEN D OFFLINE` / `STARTING OPEN D` / `WAITING FOR LOGIN` / `CONNECTED`
/// without waiting for a connect attempt. Only the exe path is ever exposed.
#[tauri::command]
pub async fn moomoo_opend_status(state: State<'_, MoomooState>) -> Result<MoomooOpenDStatus, String> {
    let snap = state.0.snapshot().await;
    Ok(MoomooOpenDStatus {
        state: snap.opend_state,
        path: snap.opend_path,
        detail: snap.opend_detail,
    })
}

/// Point Paper Party at a specific OpenD.exe. Only the file path is stored (app config
/// dir); the next connect re-evaluates the gateway and (re)launches if it is down.
#[tauri::command]
pub async fn moomoo_set_opend_path(
    state: State<'_, MoomooState>,
    args: MoOpenDPathArgs,
) -> Result<MoomooOpenDStatus, String> {
    let exe = PathBuf::from(args.path.trim());
    if !exe.is_file() {
        return Err(format!("not a file: {}", exe.display()));
    }
    let name_ok = exe
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case("OpenD.exe"))
        .unwrap_or(false);
    if !name_ok {
        return Err(format!("expected an OpenD.exe executable, got {}", exe.display()));
    }
    opend::save_opend_path(state.0.app(), &exe)?;
    // Re-evaluate the gateway now (no-op when already running).
    let _ = state.0.ensure_opend().await;
    let snap = state.0.snapshot().await;
    Ok(MoomooOpenDStatus {
        state: snap.opend_state,
        path: snap.opend_path,
        detail: snap.opend_detail,
    })
}

#[tauri::command]
pub async fn moomoo_disconnect(state: State<'_, MoomooState>) -> Result<MoomooStreamSnapshot, String> {
    state.0.disconnect().await
}

#[tauri::command]
pub async fn moomoo_subscribe(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooStreamSnapshot, String> {
    state.0.subscribe(&args.symbol).await
}

#[tauri::command]
pub async fn moomoo_unsubscribe(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooStreamSnapshot, String> {
    state.0.unsubscribe(&args.symbol).await
}

#[tauri::command]
pub async fn moomoo_subscribe_bars(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooStreamSnapshot, String> {
    state.0.subscribe_bars(&args.symbol).await
}

#[tauri::command]
pub async fn moomoo_unsubscribe_bars(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooStreamSnapshot, String> {
    state.0.unsubscribe_bars(&args.symbol).await
}

#[tauri::command]
pub async fn moomoo_subscribe_depth(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooStreamSnapshot, String> {
    state.0.subscribe_depth(&args.symbol).await
}

#[tauri::command]
pub async fn moomoo_unsubscribe_depth(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooStreamSnapshot, String> {
    state.0.unsubscribe_depth(&args.symbol).await
}

/// Historical bootstrap for one symbol (1m + 5m aggregated from 1m + daily best-effort).
#[tauri::command]
pub async fn moomoo_get_bars(
    state: State<'_, MoomooState>,
    args: MoBarsArgs,
) -> Result<MoomooBarBootstrap, String> {
    let start = std::time::Instant::now();
    // Resolve the channel filter. An absent or empty filter means "everything" so no existing
    // caller can silently lose a channel; a narrow filter only skips work the caller does not
    // read. `5m` is still honoured exactly as before when a caller explicitly asks for it.
    let channels = resolve_bar_channels(args.timeframes.as_ref());
    let result = state.0.get_bars_with_channels(
        &args.symbol,
        args.start_iso.as_deref(),
        args.end_iso.as_deref(),
        args.limit,
        channels,
    ).await;
    match &result {
        Ok(bs) => {
            let err_summary = bs
                .errors
                .iter()
                .map(|e| format!("{}={}", e.timeframe, e.detail))
                .collect::<Vec<_>>()
                .join("; ");
            eprintln!(
                "[dizer-trader runtime] moomoo_get_bars {} -> 1m={} 5m={} D={} ({}ms) first_1m={:?} last_1m={:?} first_D={:?} last_D={:?} errors=[{}]",
                bs.symbol,
                bs.one_minute_bars.len(),
                bs.five_minute_bars.len(),
                bs.daily_bars.len(),
                start.elapsed().as_millis(),
                bs.one_minute_bars.first().map(|b| b.timestamp),
                bs.one_minute_bars.last().map(|b| b.timestamp),
                bs.daily_bars.first().map(|b| b.timestamp),
                bs.daily_bars.last().map(|b| b.timestamp),
                err_summary
            );
        }
        Err(e) => eprintln!(
            "[dizer-trader runtime] moomoo_get_bars {} -> ERR {e} ({}ms)",
            args.symbol,
            start.elapsed().as_millis()
        ),
    }
    result
}

#[tauri::command]
pub async fn moomoo_get_snapshot(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooSnapshot, String> {
    state.0.get_snapshot(&args.symbol).await
}
