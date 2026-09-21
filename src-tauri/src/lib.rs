// TradeZero backend connectivity lives here. Read-only milestone: every exposed command
// performs read-only broker GETs; credentials are read from the backend environment only.
mod tradezero;

use tradezero::commands::{TradeZeroState, tz_connect, tz_connection_state, tz_disconnect, tz_get_balance, tz_get_orders, tz_get_positions};

// Alpaca is a MARKET DATA provider only. It never submits, cancels, or modifies orders;
// credentials are read from the backend environment only.
mod alpaca;

use alpaca::commands::{
    AlpacaState, alpaca_connect, alpaca_disconnect, alpaca_get_bars, alpaca_get_snapshot,
    alpaca_state, alpaca_subscribe, alpaca_unsubscribe,
};

// Moomoo is a MARKET DATA provider only (read-only through the local OpenD gateway).
// It never submits, cancels, or modifies orders; the gateway holds the authenticated
// session and credentials never appear in the frontend or in this backend layer.
mod moomoo;

use moomoo::commands::{
    MoomooState, moomoo_connect, moomoo_disconnect, moomoo_get_bars, moomoo_get_snapshot,
    moomoo_subscribe, moomoo_subscribe_depth, moomoo_unsubscribe, moomoo_unsubscribe_depth,
};
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Loads .env from the project root (walks up from the src-tauri working dir). Optional:
    // credentials can instead be injected through the process environment.
    let _ = dotenvy::dotenv();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(TradeZeroState::default())
        .manage(AlpacaState::default())
        .setup(|app| {
            let client = moomoo::client::Client::new(app.handle().clone());
            app.manage(MoomooState(std::sync::Arc::new(client)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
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
            moomoo_subscribe,
            moomoo_unsubscribe,
            moomoo_subscribe_depth,
            moomoo_unsubscribe_depth,
            moomoo_get_bars,
            moomoo_get_snapshot,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
