//! Developer-only LIVE capability probe against the Webull openapi.
//!
//! Proves — against the REAL Webull endpoints — what the current app key actually
//! delivers RIGHT NOW (market closed on weekends): signed HTTPS bars (M1/D1) and
//! snapshot, plus a STRUCTURAL streaming check (MQTT CONNACK → HTTP subscribe →
//! observe every pushed topic for a few seconds). It deliberately goes through the
//! production `webull::client::WebullClient` + `webull::protocol` so the evidence
//! matches the app's code path (no re-implementation drift).
//!
//! Run (dotenv loads WEBULL_* from the project-root `.env`):
//!   cargo run --manifest-path src-tauri/Cargo.toml --bin webull_probe [SYMBOL...]
//!
//! Read-only: REST reads + one streaming subscription; no trading calls.
//! Honest reporting: it prints exactly what the API returns — an empty/errored
//! response is recorded as such, never filled in.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri_app_lib::webull::client::WebullClient;
use tauri_app_lib::webull::models::parse_f64;
use tauri_app_lib::webull::protocol::{
    parse_publish, parse_quote, parse_snapshot, parse_tick, PACKET_CONNACK, PACKET_PUBLISH,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const LISTEN_SECS: u64 = 12;
const READ_POLL_MS: u64 = 500;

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

fn hex_id(seed: &str) -> String {
    use md5::{Digest, Md5};
    let digest = Md5::digest(seed.as_bytes());
    digest
        .iter()
        .map(|b| format!("{:02X}", b))
        .collect::<String>()
}

async fn read_packet<S: AsyncReadExt + AsyncWriteExt + Unpin>(
    stream: &mut S,
) -> std::io::Result<Option<(u8, u8, Vec<u8>)>> {
    let mut first = [0u8; 1];
    stream.read_exact(&mut first).await?;
    let packet_type = first[0] >> 4;
    let flags = first[0] & 0x0f;
    let mut multiplier = 1usize;
    let mut length = 0usize;
    loop {
        let mut byte = [0u8; 1];
        stream.read_exact(&mut byte).await?;
        length += ((byte[0] & 0x7f) as usize) * multiplier;
        if byte[0] & 0x80 == 0 {
            break;
        }
        multiplier = multiplier.saturating_mul(128);
    }
    let mut payload = vec![0u8; length];
    if length > 0 {
        stream.read_exact(&mut payload).await?;
    }
    Ok(Some((packet_type, flags, payload)))
}

#[tokio::main]
async fn main() {
    let _ = dotenvy::dotenv();
    let symbols = std::env::args()
        .skip(1)
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty())
        .collect::<Vec<String>>();
    let symbols = if symbols.is_empty() {
        vec!["AAPL".to_string(), "NVDA".to_string(), "TSLA".to_string()]
    } else {
        symbols
    };

    match probe(&symbols).await {
        Ok(()) => println!("[webull_probe] done"),
        Err(err) => println!("[webull_probe] FAILED: {}", err),
    }
}

async fn probe(symbols: &[String]) -> Result<(), String> {
    let client = WebullClient::from_env().map_err(|e| e.message())?;
    println!(
        "[webull_probe] env: feed={} host={} mqtt={}:{} (creds present)",
        client.feed, client.host, client.mqtt_host, client.mqtt_port
    );

    // ---- REST: bars + snapshot ----
    for sym in symbols {
        match client.get_bars(sym).await {
            Ok(bars) => {
                let first = bars.first().map(|b| b.time.clone()).unwrap_or_default();
                let last = bars.last().map(|b| b.time.clone()).unwrap_or_default();
                println!(
                    "[rest] {sym} M1 bars={} first='{first}' last='{last}' (count requested=500)",
                    bars.len()
                );
            }
            Err(err) => println!("[rest] {sym} M1 ERR: {}", err.message()),
        }
        match client.get_daily_bars(sym).await {
            Ok(bars) => {
                let first = bars.first().map(|b| b.time.clone()).unwrap_or_default();
                let last = bars.last().map(|b| b.time.clone()).unwrap_or_default();
                println!(
                    "[rest] {sym} D1 bars={} first='{first}' last='{last}' (count requested=400)",
                    bars.len()
                );
            }
            Err(err) => println!("[rest] {sym} D1 ERR: {}", err.message()),
        }
        match client.get_snapshot(sym).await {
            Ok(Some(snap)) => {
                let app = snap.to_app();
                let quote = app
                    .last_quote
                    .as_ref()
                    .map(|q| format!("bid={} ask={} last={} qtime={}", q.bid, q.ask, q.last, utc(q.timestamp_ms)))
                    .unwrap_or_else(|| "lastQuote=none".to_string());
                println!(
                    "[rest] {sym} SNAPSHOT {:?} OHLC={:?}/{:?}/{:?} prevClose={:?} volume={:?} change={:?}({:?}%) lastTradeTime={:?}",
                    quote,
                    app.open,
                    app.high,
                    app.low,
                    app.previous_close,
                    app.volume,
                    app.change,
                    app.change_ratio,
                    app.last_trade_time_ms.map(utc),
                );
            }
            Ok(None) => println!("[rest] {sym} SNAPSHOT: no payload for symbol"),
            Err(err) => println!("[rest] {sym} SNAPSHOT ERR: {}", err.message()),
        }
    }

    // ---- Structural streaming: MQTT CONNACK → HTTP subscribe → observe ----
    let address = format!("{}:{}", client.mqtt_host, client.mqtt_port);
    let tcp = TcpStream::connect(&address)
        .await
        .map_err(|e| format!("MQTT connect {address} failed: {e}"))?;
    let connector = native_tls::TlsConnector::new().map_err(|e| format!("TLS init: {e}"))?;
    let connector = tokio_native_tls::TlsConnector::from(connector);
    let mut stream = connector
        .connect(&client.mqtt_host, tcp)
        .await
        .map_err(|e| format!("TLS handshake to {} failed: {e}", client.mqtt_host))?;

    let seed = format!("{}", now_ms());
    let session_id = format!("pp-{seed}");
    let password = hex_id(&format!("pw-{seed}"));
    let connect = tauri_app_lib::webull::protocol::encode_connect(
        &session_id,
        &client.credentials.app_key,
        &password,
    );
    stream
        .write_all(&connect)
        .await
        .map_err(|e| format!("CONNECT write failed: {e}"))?;

    match tokio::time::timeout(Duration::from_secs(15), read_packet(&mut stream)).await {
        Ok(Ok(Some((packet_type, _, payload)))) if packet_type == PACKET_CONNACK && payload.len() >= 2 => {
            let rc = payload[1];
            if rc == 0 {
                println!("[stream] CONNACK accepted (return code 0) session={session_id}");
            } else {
                println!("[stream] CONNACK REJECTED return code={rc}");
                return Err(format!("MQTT CONNACK return code {rc}"));
            }
        }
        other => {
            return Err(format!("expected CONNACK, got {:?}", other));
        }
    }

    if let Err(err) = client.http_subscribe(&session_id, symbols).await {
        println!("[stream] http_subscribe FAILED: {}", err.message());
        return Err(err.message());
    }
    println!("[stream] http_subscribe OK for {} (sub_types={:?})", symbols.len(), "SNAPSHOT,QUOTE,TICK");

    let deadline = Instant::now() + Duration::from_secs(LISTEN_SECS);
    let mut counts: std::collections::HashMap<String, u32> = std::collections::HashMap::new();
    loop {
        if Instant::now() >= deadline {
            break;
        }
        match tokio::time::timeout(Duration::from_millis(READ_POLL_MS), read_packet(&mut stream)).await {
            Ok(Ok(Some((packet_type, flags, payload)))) => {
                if packet_type != PACKET_PUBLISH {
                    continue;
                }
                let Some(publish) = parse_publish(flags, &payload) else {
                    continue;
                };
                let topic = publish.topic.clone();
                *counts.entry(topic.clone()).or_default() += 1;
                let recv = utc(now_ms());
                match topic.as_str() {
                    "quote" => {
                        let msg = parse_quote(&publish.payload);
                        if !msg.basic.symbol.is_empty() {
                            let bid = msg.bids.first().map(|l| parse_f64(&l.price).unwrap_or(0.0)).unwrap_or(0.0);
                            let ask = msg.asks.first().map(|l| parse_f64(&l.price).unwrap_or(0.0)).unwrap_or(0.0);
                            println!("[stream] quote {} recv={recv} bid={bid} ask={ask} sess={}", msg.basic.symbol, msg.basic.trading_session);
                        }
                    }
                    "snapshot" => {
                        let msg = parse_snapshot(&publish.payload);
                        if !msg.basic.symbol.is_empty() {
                            println!(
                                "[stream] snapshot {} recv={recv} price={} volume={} sess={}",
                                msg.basic.symbol, msg.price, msg.volume, msg.basic.trading_session
                            );
                        }
                    }
                    "tick" => {
                        let msg = parse_tick(&publish.payload);
                        if !msg.basic.symbol.is_empty() {
                            println!(
                                "[stream] tick {} recv={recv} ts={} price={} size={} side={}",
                                msg.basic.symbol, msg.time, msg.price, msg.volume, msg.side
                            );
                        }
                    }
                    _ => {
                        if !publish.payload.is_empty() {
                            println!("[stream] topic '{topic}' recv={recv} payload={} bytes", publish.payload.len());
                        }
                    }
                }
            }
            Ok(Ok(None)) => {}
            Ok(Err(e)) => {
                println!("[stream] read error: {e}");
                break;
            }
            Err(_) => {}
        }
    }
    let _ = stream.write_all(&[0xE0, 0x00]).await;
    println!(
        "[stream] observed topics over ~{LISTEN_SECS}s: {:?}",
        counts
    );
    if counts.is_empty() {
        println!("[stream] NO streaming payloads arrived during the listen window (market-session limitation — expected when closed).");
    }
    Ok(())
}