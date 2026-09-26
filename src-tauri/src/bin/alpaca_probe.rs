//! Developer-only LIVE capability probe against the real Alpaca market-data account.
//!
//! Proves — against the REAL Alpaca endpoints with the account's own IEX plan — what the
//! actual credentials deliver RIGHT NOW (market closed on weekends): REST historical bars
//! (1Min / 1Day) and snapshots, plus a STRUCTURAL streaming check (WebSocket auth →
//! subscribe → observe for a few seconds → unsubscribe + confirm). It deliberately goes
//! through the production `alpaca::client::AlpacaClient`, the production wire models, and
//! the same message builders the stream uses, so the evidence matches the app's code path
//! (no re-implementation drift).
//!
//! Run (dotenv.dotenvy loads ALPACA_* from the project-root `.env`):
//!   cargo run --manifest-path src-tauri/Cargo.toml --bin alpaca_probe [SYMBOL...]
//!
//! Read-only: REST reads + one streaming subscription; no trading calls.
//! Honest reporting: it prints exactly what the API returns — an empty/errored response
//! is recorded as such, never filled in.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use tauri_app_lib::alpaca::client::AlpacaClient;
use tauri_app_lib::alpaca::models::{RawMinuteBar, RawQuote, RawTrade, session_phase};
use tauri_app_lib::alpaca::stream::{
    auth_message, subscribe_message, unsubscribe_message,
};
use tokio_tungstenite::tungstenite::Message;

const LISTEN_SECS: u64 = 12;
const CONFIRM_SECS: u64 = 2;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn utc(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
        .unwrap_or_else(|| format!("<invalid:{ms}>"))
}

/// RFC3339 (T separator, Z suffix) — the format Alpaca's REST `start`/`end` params require.
fn utc_param(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default()
}

#[tokio::main]
async fn main() {
    let _ = dotenvy::dotenv();
    let rest_only = std::env::args().any(|a| a == "--rest-only");
    let symbols = std::env::args()
        .skip(1)
        .filter(|s| s != "--rest-only")
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty())
        .collect::<Vec<String>>();
    let symbols = if symbols.is_empty() {
        vec![
            "AAPL".to_string(),
            "NVDA".to_string(),
            "MSFT".to_string(),
            "SOFI".to_string(),
            "RIVN".to_string(),
            "RKLB".to_string(),
            "ACHR".to_string(),
            "HOOD".to_string(),
        ]
    } else {
        symbols
    };

    match probe(&symbols, rest_only).await {
        Ok(()) => println!("[alpaca_probe] done"),
        Err(err) => println!("[alpaca_probe] FAILED: {err}"),
    }
}

async fn probe(symbols: &[String], rest_only: bool) -> Result<(), String> {
    let client = AlpacaClient::from_env().map_err(|e| e.message())?;
    let stream_url = std::env::var("ALPACA_STREAM_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("wss://stream.data.alpaca.markets/v2/{}", client.feed));
    println!(
        "[alpaca_probe] env: feed={} base={} stream={} (creds present, plan=free IEX)",
        client.feed, client.base_url, stream_url
    );

    // ---- REST: 1Min + 1Day bars + snapshot, exactly the commands.rs code path ----
    let now = now_ms();
    for sym in symbols {
        let start_1m = utc_param(now - 48 * 3600 * 1000);
        let end_1m = utc_param(now);
        match client.get_bars(sym, "1Min", &start_1m, &end_1m, 1000).await {
            Ok(bars) => {
                let first = bars.first().map(|b| b.timestamp.clone()).unwrap_or_default();
                let last = bars.last().map(|b| b.timestamp.clone()).unwrap_or_default();
                let sorted = bars.windows(2).all(|w| w[0].timestamp <= w[1].timestamp);
                println!(
                    "[rest] {sym} 1Min bars={} first='{first}' last='{last}' ascending_sort={sorted} (window=48h limit=1000)",
                    bars.len()
                );
            }
            Err(err) => println!("[rest] {sym} 1Min ERR: {}", err.message()),
        }
        let start_d = utc_param(now - 365 * 24 * 3600 * 1000);
        match client.get_bars(sym, "1Day", &start_d, &end_1m, 365).await {
            Ok(bars) => {
                let first = bars.first().map(|b| b.timestamp.clone()).unwrap_or_default();
                let last = bars.last().map(|b| b.timestamp.clone()).unwrap_or_default();
                println!(
                    "[rest] {sym} 1Day bars={} first='{first}' last='{last}' (window=365d limit=365)",
                    bars.len()
                );
            }
            Err(err) => println!("[rest] {sym} 1Day ERR: {}", err.message()),
        }
        match client.get_snapshot(sym).await {
            Ok(snap) => {
                let quote = snap
                    .latest_quote
                    .as_ref()
                    .and_then(|q| q.to_app(&client.feed))
                    .map(|q| {
                        format!(
                            "bid={} ask={} bsz={} asz={} qtime={}",
                            q.bid,
                            q.ask,
                            q.bid_size,
                            q.ask_size,
                            utc(q.timestamp_ms)
                        )
                    })
                    .unwrap_or_else(|| "lastQuote=none".to_string());
                let trade = snap
                    .latest_trade
                    .as_ref()
                    .and_then(|t| t.to_app(&client.feed))
                    .map(|t| format!("price={} size={} ex={} ttime={}", t.price, t.size, t.exchange, utc(t.timestamp_ms)))
                    .unwrap_or_else(|| "latestTrade=none".to_string());
                let daily = snap.daily_bar.as_ref().and_then(|b| b.to_app(sym, "D")).map(|b| {
                    format!("o={} h={} l={} c={} v={} t={}", b.open, b.high, b.low, b.close, b.volume, utc(b.timestamp))
                });
                let prev = snap.prev_daily_bar.as_ref().and_then(|b| b.to_app(sym, "D")).map(|b| {
                    format!("c={} v={} t={}", b.close, b.volume, utc(b.timestamp))
                });
                println!(
                    "[rest] {sym} SNAPSHOT quote=({quote}) trade=({trade}) daily=[{}] prevDaily=[{}]",
                    daily.unwrap_or_else(|| "none".to_string()),
                    prev.unwrap_or_else(|| "none".to_string()),
                );
            }
            Err(err) => println!("[rest] {sym} SNAPSHOT ERR: {}", err.message()),
        }
    }

    // ---- Structural streaming: WS auth -> subscribe -> observe -> unsubscribe ----
    if rest_only {
        println!("[stream] skipped (--rest-only)");
        return Ok(());
    }
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(20),
        tokio_tungstenite::connect_async(&stream_url),
    )
    .await
    .map_err(|_| format!("WS connect timed out: {stream_url}"))?
    .map_err(|e| format!("WS connect failed: {e}"))?;

    ws.send(Message::Text(
        auth_message(&client.credentials.key_id, &client.credentials.secret_key).into(),
    ))
    .await
    .map_err(|e| format!("auth send failed: {e}"))?;

    let acknowledged = wait_for_marker(&mut ws, "success", "error", 12).await?;
    let phase = serde_json::to_string(&session_phase(now_ms())).unwrap_or_default();
    println!("[stream] auth {acknowledged} (feed={}) session_phase={}", client.feed, phase);

    ws.send(Message::Text(subscribe_message(symbols).into()))
        .await
        .map_err(|e| format!("subscribe send failed: {e}"))?;
    println!("[stream] subscribe sent for {}: {:?}", symbols.len(), symbols);

    let deadline = Instant::now() + Duration::from_secs(LISTEN_SECS);
    let mut success = 0u32;
    let mut confirm = 0u32;
    let mut error = 0u32;
    let mut quotes: Vec<String> = Vec::new();
    let mut trades: Vec<String> = Vec::new();
    let mut bars: Vec<String> = Vec::new();
    let mut unknown = 0u32;

    loop {
        if Instant::now() >= deadline {
            break;
        }
        match tokio::time::timeout(
            Duration::from_millis(750),
            ws.next(),
        )
        .await
        {
            Ok(Some(Ok(Message::Text(text)))) => {
                let items: Vec<serde_json::Value> = match serde_json::from_str(&text) {
                    Ok(v) => v,
                    Err(_) => {
                        unknown += 1;
                        continue;
                    }
                };
                for item in &items {
                    let marker = item.get("T").and_then(|t| t.as_str()).unwrap_or_default();
                    match marker {
                        "success" => success += 1,
                        "subscription" => {
                            confirm += 1;
                            let mut names: Vec<String> = Vec::new();
                            for key in ["trades", "quotes", "bars"] {
                                if let Some(list) = item.get(key).and_then(|v| v.as_array()) {
                                    names.extend(list.iter().filter_map(|s| s.as_str().map(|s| s.to_string())));
                                }
                            }
                            println!("[stream] subscription confirmed ({}): {names:?}", names.len());
                        }
                        "error" => {
                            error += 1;
                            let code = item.get("code").and_then(|c| c.as_u64()).unwrap_or(0);
                            let message = item
                                .get("msg")
                                .and_then(|m| m.as_str())
                                .unwrap_or("stream error");
                            println!("[stream] ERROR code={code} msg={message}");
                        }
                        "q" => {
                            if let Ok(raw) = serde_json::from_value::<RawQuote>(item.clone()) {
                                if let Some(a) = raw.to_app(&client.feed) {
                                    quotes.push(format!("{} bid={} ask={} t={}", a.symbol, a.bid, a.ask, utc(a.timestamp_ms)));
                                }
                            }
                        }
                        "t" => {
                            if let Ok(raw) = serde_json::from_value::<RawTrade>(item.clone()) {
                                if let Some(a) = raw.to_app(&client.feed) {
                                    trades.push(format!("{} p={} s={} t={}", a.symbol, a.price, a.size, utc(a.timestamp_ms)));
                                }
                            }
                        }
                        "b" | "u" => {
                            if let Ok(raw) = serde_json::from_value::<RawMinuteBar>(item.clone()) {
                                let sym = if raw.symbol.is_empty() { "?" } else { &raw.symbol };
                                if let Some(a) = raw.to_app(sym, "1m") {
                                    bars.push(format!("{}{} o={} c={} v={} t={}", if marker == "u" { "update:" } else { "" }, a.symbol, a.open, a.close, a.volume, utc(a.timestamp)));
                                }
                            }
                        }
                        _ => unknown += 1,
                    }
                }
            }
            Ok(Some(Ok(Message::Ping(_)))) => {}
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(e))) => {
                println!("[stream] read error: {e}");
                break;
            }
            Ok(None) => {
                println!("[stream] connection closed by server");
                break;
            }
            Err(_) => {}
        }
    }

    ws.send(Message::Text(unsubscribe_message(symbols).into()))
        .await
        .map_err(|e| format!("unsubscribe send failed: {e}"))?;
    println!("[stream] unsubscribe sent, awaiting confirmation (~{CONFIRM_SECS}s)…");
    let confirm_deadline = Instant::now() + Duration::from_secs(CONFIRM_SECS);
    while Instant::now() < confirm_deadline {
        match tokio::time::timeout(Duration::from_millis(500), ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let items: Vec<serde_json::Value> = serde_json::from_str(&text).unwrap_or_default();
                for item in &items {
                    if item.get("T").and_then(|t| t.as_str()) == Some("subscription") {
                        let mut names: Vec<String> = Vec::new();
                        for key in ["trades", "quotes", "bars"] {
                            if let Some(list) = item.get(key).and_then(|v| v.as_array()) {
                                names.extend(list.iter().filter_map(|s| s.as_str().map(|s| s.to_string())));
                            }
                        }
                        println!("[stream] unsubscribe confirmed, remaining installed: {names:?}");
                    }
                }
            }
            Ok(_) => {}
            Err(_) => {}
        }
    }

    let _ = ws.close(None).await;
    println!("[stream] success={success} confirm={confirm} error={error} quotes={} trades={} bars={} unknown={unknown}", quotes.len(), trades.len(), bars.len());
    for q in quotes.iter() { println!("[stream] quote {q}"); }
    for t in trades.iter() { println!("[stream] trade {t}"); }
    for b in bars.iter() { println!("[stream] bar {b}"); }
    if quotes.is_empty() && trades.is_empty() && bars.is_empty() {
        println!("[stream] NO streaming payloads arrived during the listen window (market-session limitation — expected when closed).");
    }
    Ok(())
}

/// Waits for a marker item ("success"/"error") from the auth flow.
async fn wait_for_marker(
    ws: &mut (impl futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin),
    ok_marker: &str,
    err_marker: &str,
    timeout_secs: u64,
) -> Result<String, String> {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        if Instant::now() >= deadline {
            return Err(format!("timed out waiting for auth {ok_marker}"));
        }
        match tokio::time::timeout(Duration::from_millis(750), ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let items: Vec<serde_json::Value> = serde_json::from_str(&text).unwrap_or_default();
                for item in items {
                    match item.get("T").and_then(|t| t.as_str()) {
                        Some(m) if m == ok_marker => return Ok(format!("accepted ({ok_marker})")),
                        Some(m) if m == err_marker => {
                            let code = item.get("code").and_then(|c| c.as_u64()).unwrap_or(0);
                            let message = item.get("msg").and_then(|m| m.as_str()).unwrap_or("none");
                            return Err(format!("auth {err_marker}: code={code} msg={message}"));
                        }
                        _ => {}
                    }
                }
            }
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(e))) => return Err(format!("auth read error: {e}")),
            Ok(None) => return Err("server closed during auth".to_string()),
            Err(_) => {}
        }
    }
}