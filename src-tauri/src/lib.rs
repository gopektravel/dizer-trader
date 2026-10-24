// TradeZero backend connectivity lives here. Read-only milestone: every exposed command
// performs read-only broker GETs; credentials are read from the backend environment only.
mod tradezero;

use tradezero::commands::{TradeZeroState, tz_connect, tz_connection_state, tz_disconnect, tz_get_balance, tz_get_orders, tz_get_positions};

// Alpaca is a MARKET DATA provider only. It never submits, cancels, or modifies orders;
// credentials are read from the backend environment only.
// Exported so developer-only probes (e.g. `src/bin/alpaca_probe.rs`) share the exact
// same client/stream code paths as the Tauri app.
pub mod alpaca;

use alpaca::commands::{
    AlpacaState, alpaca_connect, alpaca_disconnect, alpaca_get_bars, alpaca_get_snapshot,
    alpaca_state, alpaca_subscribe, alpaca_unsubscribe,
};

// Moomoo is a MARKET DATA provider only (read-only through the local OpenD gateway).
// It never submits, cancels, or modifies orders; the gateway holds the authenticated
// session and credentials never appear in the frontend or in this backend layer.
//
// Exported so developer-only probes and conformance runners (e.g.
// `src/bin/ticker_conformance.rs`) can execute the SAME decoding/admission code the live app
// uses. This is a visibility change only — nothing about the module's behaviour or the app's
// API surface changes, and it mirrors `webull` below for the identical reason.
pub mod moomoo;

/// Public re-export so developer-only raw-wire probes (e.g. `src/bin/raw_probe.rs`)
/// can drive the MTAP protocol directly without routing through the Tauri app.
pub use moomoo::protocol;

use moomoo::commands::{
    MoomooState, moomoo_connect, moomoo_disconnect, moomoo_get_bars, moomoo_get_snapshot,
    moomoo_opend_status, moomoo_set_opend_path, moomoo_subscribe, moomoo_subscribe_bars,
    moomoo_subscribe_depth, moomoo_unsubscribe, moomoo_unsubscribe_bars, moomoo_unsubscribe_depth,
};

// Webull is a MARKET DATA provider only (Level 1 backup + Time & Sales). It never submits,
// cancels, or modifies orders; WEBULL_* credentials are read from the backend environment.
// Exported so developer-only probes (e.g. `src/bin/webull_probe.rs`) share the exact same
// client/protocol code paths as the Tauri app.
pub mod webull;

use webull::commands::{
    WebullState, webull_cancel_bars, webull_connect, webull_disconnect, webull_get_bars,
    webull_get_snapshot, webull_state, webull_subscribe, webull_unsubscribe,
};
use tauri::Manager;

/// Bridges frontend runtime-boundary evidence into the captured backend stdout so a
/// QA run can trace historical data end-to-end without a GUI debugger.
#[tauri::command]
fn debug_log(msg: String) {
    eprintln!("[frontend] {msg}");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Loads .env from the project root (walks up from the src-tauri working dir). Optional:
    // credentials can instead be injected through the process environment.
    let _ = dotenvy::dotenv();
    // Also try to load from app config dir for installed app credentials (deferred to setup)
    // so we have access to app.handle().path()

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // When a second instance is launched, focus the existing window.
            // First make it visible (show/unminimize), then set focus.
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                // Show and unminimize before focusing.
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .manage(TradeZeroState::default())
        .manage(AlpacaState::default())
        .manage(WebullState::default())
        .setup(|app| {
            // Load installed app .env from %APPDATA%\Dizer Trader\.env
            // dotenvy::from_path does NOT override existing process env vars,
            // so process environment always wins over the installed .env.
            if let Some(appdata) = std::env::var_os("APPDATA") {
                let installed_env = std::path::PathBuf::from(appdata)
                    .join("Dizer Trader")
                    .join(".env");
                if installed_env.exists() {
                    let _ = dotenvy::from_path(installed_env);
                }
            }

            let client = std::sync::Arc::new(moomoo::client::Client::new(app.handle().clone()));
            app.manage(MoomooState(client.clone()));
            // Auto-start the Moomoo OpenD gateway in the background: probe 127.0.0.1:11111,
            // launch OpenD.exe when down, and report the lifecycle honestly. Non-blocking —
            // Dizer Trader starts regardless, and Alpaca/Webull are never affected.
            tauri::async_runtime::spawn(async move {
                match client.ensure_opend().await {
                    Ok(()) => eprintln!("[dizer-trader opend] gateway ready at startup"),
                    Err(e) => eprintln!("[dizer-trader opend] startup ensure: {e}"),
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            debug_log,
            tz_connect,
            tz_connection_state,
            tz_get_balance,
            tz_get_positions,
            tz_get_orders,
            tz_disconnect,
            alpaca_connect,
            alpaca_disconnect,
            alpaca_state,
            alpaca_subscribe,
            alpaca_unsubscribe,
            alpaca_get_bars,
            alpaca_get_snapshot,
            moomoo_connect,
            moomoo_disconnect,
            moomoo_opend_status,
            moomoo_set_opend_path,
            moomoo_subscribe,
            moomoo_unsubscribe,
            moomoo_subscribe_bars,
            moomoo_unsubscribe_bars,
            moomoo_subscribe_depth,
            moomoo_unsubscribe_depth,
            moomoo_get_bars,
            moomoo_get_snapshot,
            webull_connect,
            webull_disconnect,
            webull_state,
            webull_subscribe,
            webull_unsubscribe,
            webull_get_bars,
            webull_cancel_bars,
            webull_get_snapshot,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
