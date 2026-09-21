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
pub async fn moomoo_subscribe_depth(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooStreamSnapshot, String> {
    state.0.subscribe_depth(&args.symbol).await
}

#[tauri::command]
pub async fn moomoo_unsubscribe_depth(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooStreamSnapshot, String> {
    state.0.unsubscribe_depth(&args.symbol).await
}

#[tauri::command]
pub async fn moomoo_get_bars(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooBarBootstrap, String> {
    state.0.get_bars(&args.symbol).await
}

#[tauri::command]
pub async fn moomoo_get_snapshot(state: State<'_, MoomooState>, args: MoSymbolArgs) -> Result<MoomooSnapshot, String> {
    state.0.get_snapshot(&args.symbol).await
}