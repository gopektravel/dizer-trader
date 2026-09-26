use crate::moomoo::client::Client;
use crate::moomoo::models::*;
use serde::Deserialize;
use std::sync::Arc;
use tauri::State;

pub struct MoomooState(pub Arc<Client>);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoSymbolArgs {
    pub symbol: String,
}

#[tauri::command]
pub async fn moomoo_connect(state: State<'_, MoomooState>) -> Result<MoomooStreamSnapshot, String> {
    state.0.connect().await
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
    args: MoSymbolArgs,
) -> Result<MoomooBarBootstrap, String> {
    let start = std::time::Instant::now();
    let result = state.0.get_bars(&args.symbol).await;
    match &result {
        Ok(bs) => {
            let err_summary = bs
                .errors
                .iter()
                .map(|e| format!("{}={}", e.timeframe, e.detail))
                .collect::<Vec<_>>()
                .join("; ");
            eprintln!(
                "[paper-party runtime] moomoo_get_bars {} -> 1m={} 5m={} D={} ({}ms) first_1m={:?} last_1m={:?} first_D={:?} last_D={:?} errors=[{}]",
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
            "[paper-party runtime] moomoo_get_bars {} -> ERR {e} ({}ms)",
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