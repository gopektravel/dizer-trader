// TradeZero backend connectivity lives here. Read-only milestone: every exposed command
// performs read-only broker GETs; credentials are read from the backend environment only.
mod tradezero;

use tradezero::commands::{TradeZeroState, tz_connect, tz_connection_state, tz_disconnect, tz_get_balance, tz_get_orders, tz_get_positions};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Loads .env from the project root (walks up from the src-tauri working dir). Optional:
    // credentials can instead be injected through the process environment.
    let _ = dotenvy::dotenv();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(TradeZeroState::default())
        .invoke_handler(tauri::generate_handler![
            tz_connect,
            tz_connection_state,
            tz_get_balance,
            tz_get_positions,
            tz_get_orders,
            tz_disconnect
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
