//! Developer-only LIVE probe against a real local Moomoo OpenD gateway.
//!
//! This is NOT part of the normal test suite (`#[ignore]`). It exercises the
//! EXISTING production `moomoo::client::Client` over a real TCP connection to
//! OpenD — the same code path the Tauri app uses — and prints a stage-by-stage
//! PASS / FAIL / NOT VERIFIED report. Read-only market data only: it never
//! touches trading, orders, or account writes.
//!
//! Runtime prerequisites (not code failures):
//!   - Moomoo OpenD gateway listening on 127.0.0.1:11111
//!   - OpenD signed in (quote login) so US market data can resolve
//!
//! Run explicitly:
//!   cargo test --manifest-path src-tauri/Cargo.toml --lib moomoo::live_opend -- --ignored --nocapture
//!
//! During a closed US market, live pushes are expected to be silent; that is
//! reported as NOT VERIFIED (never FAIL) per the verification contract.

use crate::moomoo::client::Client;
use serde_json::Value as Json;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Listener;
use tokio::time::sleep;

const SYMBOL: &str = "NVDA";
const GATEWAY: &str = "127.0.0.1:11111";

fn utc(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .map(|d| d.format("%Y-%m-%d %H:%M:%S UTC").to_string())
        .unwrap_or_else(|| "<invalid ms>".into())
}

#[test]
#[ignore = "developer-only live probe requiring a local signed-in Moomoo OpenD gateway on 127.0.0.1:11111"]
fn live_opend_probe_live() {
    // tao/wry requires its event loop on the OS main thread; the test harness
    // runs `#[test]` fns there, so drive the async body via block_on.
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime for live probe");
    rt.block_on(live_opend_probe());
}

async fn live_opend_probe() {
    let mut failures: Vec<String> = Vec::new();

    let addr: std::net::SocketAddr = GATEWAY.parse().expect("static gateway address");
    if std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_err() {
        println!("[SKIP] OpenD gateway not reachable at {GATEWAY}. Start OpenD first; no code failure.");
        return;
    }
    println!("[PASS] TCP: OpenD reachable at {GATEWAY}");

    // Headless Tauri app (no window is opened) so the production Client gets a real AppHandle.
    let app = tauri::Builder::default()
        .any_thread()
        .build(tauri::generate_context!())
        .expect("failed to build dev Tauri app for the live probe");

    let depth: Arc<Mutex<Vec<Json>>> = Arc::new(Mutex::new(Vec::new()));
    let quote: Arc<Mutex<Vec<Json>>> = Arc::new(Mutex::new(Vec::new()));
    let trade: Arc<Mutex<Vec<Json>>> = Arc::new(Mutex::new(Vec::new()));
    let bar: Arc<Mutex<Vec<Json>>> = Arc::new(Mutex::new(Vec::new()));

    let handle = app.handle().clone();
    let d0 = depth.clone();
    handle.listen_any("moomoo:depth", move |e| {
        if let Ok(v) = serde_json::from_str::<Json>(e.payload()) {
            let _ = d0.lock().map(|mut g| g.push(v));
        }
    });
    let q0 = quote.clone();
    handle.listen_any("moomoo:quote", move |e| {
        if let Ok(v) = serde_json::from_str::<Json>(e.payload()) {
            let _ = q0.lock().map(|mut g| g.push(v));
        }
    });
    let t0 = trade.clone();
    handle.listen_any("moomoo:trade", move |e| {
        if let Ok(v) = serde_json::from_str::<Json>(e.payload()) {
            let _ = t0.lock().map(|mut g| g.push(v));
        }
    });
    let b0 = bar.clone();
    handle.listen_any("moomoo:bar", move |e| {
        if let Ok(v) = serde_json::from_str::<Json>(e.payload()) {
            let _ = b0.lock().map(|mut g| g.push(v));
        }
    });

    let client = Client::new(app.handle().clone());

    // connect() = real InitConnect handshake + GetGlobalState + GetSubInfo.
    let snap = match client.connect().await {
        Ok(s) => s,
        Err(e) => {
            println!("[FAIL] CONNECT / InitConnect handshake: {e}");
            failures.push(format!("connect: {e}"));
            assert!(failures.is_empty(), "live probe failures: {failures:?}");
            return;
        }
    };
    println!(
        "[PASS] CONNECT: production client reached CONNECTED (real InitConnect handshake completed); state={}",
        snap.state
    );
    println!(
        "       entitlement_feed={} quote_right={} session_phase={:?} warning={:?}",
        snap.entitlement_feed, snap.quote_right, snap.session_phase, snap.warning_message
    );
    if snap.session_phase.is_some() {
        println!("[PASS] GLOBAL STATE: real GetGlobalState applied; session_phase={:?}", snap.session_phase);
    } else {
        println!("[FAIL] GLOBAL STATE: no session phase; GetGlobalState not applied");
        failures.push("global state".into());
    }
    // Quote entitlement is only proven when OpenD actually pushes data.
    if let Some(w) = &snap.warning_message {
        println!("[INFO] OpenD warning: {w} (e.g. quote login not yet established)");
    }

    // NVDA snapshot.
    match client.get_snapshot(SYMBOL).await {
        Ok(s) => {
            println!("[PASS] NVDA SNAPSHOT returned");
            println!(
                "       last_trade_price={:?} last_trade_time_ms={}",
                s.last_trade_price,
                s.last_trade_time_ms.map(utc).unwrap_or_else(|| "<none>".into())
            );
            if let Some(q) = &s.last_quote {
                println!(
                    "       last_quote bid={} bidSize={} ask={} askSize={} last={} ts={}",
                    q.bid,
                    q.bid_size,
                    q.ask,
                    q.ask_size,
                    q.last,
                    utc(q.timestamp_ms)
                );
            }
            if let Some(d) = &s.daily_bar {
                println!(
                    "       daily_bar O={} H={} L={} C={} vol={} ts={}",
                    d.open,
                    d.high,
                    d.low,
                    d.close,
                    d.volume,
                    utc(d.timestamp)
                );
            }
        }
        Err(e) => {
            println!("[FAIL] NVDA SNAPSHOT: {e}");
            failures.push(format!("snapshot: {e}"));
        }
    }

    // NVDA historical bars.
    match client.get_bars(SYMBOL).await {
        Ok(b) => {
            println!(
                "[PASS] NVDA HISTORICAL BARS returned: 1m={} 5m={}",
                b.one_minute_bars.len(),
                b.five_minute_bars.len()
            );
            for (label, bars) in [("1m", &b.one_minute_bars), ("5m", &b.five_minute_bars)] {
                if let (Some(f), Some(l)) = (bars.first(), bars.last()) {
                    println!("       {label}: first ts={} last ts={}", utc(f.timestamp), utc(l.timestamp));
                }
            }
            let mut sane = true;
            for bars in [&b.one_minute_bars, &b.five_minute_bars] {
                if bars.iter().take(3).any(|x| x.timestamp <= 0) {
                    sane = false;
                }
            }
            if sane {
                println!("[PASS] TIMESTAMPS: bar timestamps parse as valid UTC ms (rendered above)");
            } else {
                println!("[FAIL] TIMESTAMPS: non-positive bar timestamps");
                failures.push("timestamps".into());
            }
        }
        Err(e) => {
            println!("[FAIL] NVDA HISTORICAL BARS: {e}");
            failures.push(format!("bars: {e}"));
        }
    }

    // Level 2 subscription.
    match client.subscribe_depth(SYMBOL).await {
        Ok(s) => println!("[PASS] SUBSCRIBE_DEPTH(NVDA): subscribed={:?}", s.subscribed_symbols),
        Err(e) => {
            println!("[FAIL] SUBSCRIBE_DEPTH(NVDA): {e}");
            failures.push(format!("subscribe_depth: {e}"));
        }
    }
    println!("[INFO] waiting 8s for real ORDER_BOOK pushes...");
    sleep(Duration::from_secs(8)).await;

    let snap2 = client.snapshot().await;
    if snap2.order_book_capable {
        println!(
            "[PASS] L2 ENTITLEMENT: real QOT_UPDATE_ORDER_BOOK push parsed (order_book_capable=true, quote_right={})",
            snap2.quote_right
        );
    } else {
        println!(
            "[NOT VERIFIED] L2 ENTITLEMENT: no ORDER_BOOK push in window (closed market or no L2 entitlement)"
        );
    }
    match depth.lock().unwrap().last().cloned() {
        Some(v) => {
            let bids = v.get("bids").and_then(|a| a.as_array()).map(|a| a.len()).unwrap_or(0);
            let asks = v.get("asks").and_then(|a| a.as_array()).map(|a| a.len()).unwrap_or(0);
            println!("       depth event captured: bids={bids} asks={asks}");
            let bb = v.get("bids").and_then(|a| a.as_array()).and_then(|a| a.first()).cloned();
            let ba = v.get("asks").and_then(|a| a.as_array()).and_then(|a| a.first()).cloned();
            if let Some(b) = bb {
                println!("       best_bid price={} size={} orderCount={}", b["price"], b["size"], b["orderCount"]);
            }
            if let Some(a) = ba {
                println!("       best_ask price={} size={} orderCount={}", a["price"], a["size"], a["orderCount"]);
            }
            if bids + asks > 0 {
                println!("[PASS] NVDA ORDER BOOK: real book captured (bids={bids} asks={asks})");
            } else {
                println!("[NOT VERIFIED] NVDA ORDER BOOK: ORDER_BOOK push received with zero levels (market closed)");
            }
        }
        None => println!("[NOT VERIFIED] NVDA ORDER BOOK: no ORDER_BOOK push captured in window"),
    }

    // Depth unsubscribe lifecycle.
    match client.unsubscribe_depth(SYMBOL).await {
        Ok(s) => {
            let ok = !s.subscribed_symbols.contains(&SYMBOL.to_string());
            println!(
                "[{}] UNSUBSCRIBE_DEPTH(NVDA): subscribed now {:?}",
                if ok { "PASS" } else { "FAIL" },
                s.subscribed_symbols
            );
            if !ok {
                failures.push("unsubscribe_depth".into());
            }
        }
        Err(e) => {
            println!("[FAIL] UNSUBSCRIBE_DEPTH(NVDA): {e}");
            failures.push(format!("unsubscribe_depth: {e}"));
        }
    }

    // Plain subscribe/unsubscribe lifecycle.
    match client.subscribe(SYMBOL).await {
        Ok(s) => {
            let ok = s.subscribed_symbols.contains(&SYMBOL.to_string());
            println!(
                "[{}] SUBSCRIBE(NVDA): subscribed={:?}",
                if ok { "PASS" } else { "FAIL" },
                s.subscribed_symbols
            );
            if !ok {
                failures.push("subscribe".into());
            }
        }
        Err(e) => {
            println!("[FAIL] SUBSCRIBE(NVDA): {e}");
            failures.push(format!("subscribe: {e}"));
        }
    }
    sleep(Duration::from_secs(4)).await;
    match client.unsubscribe(SYMBOL).await {
        Ok(s) => {
            let ok = !s.subscribed_symbols.contains(&SYMBOL.to_string());
            println!(
                "[{}] UNSUBSCRIBE(NVDA): subscribed now {:?}",
                if ok { "PASS" } else { "FAIL" },
                s.subscribed_symbols
            );
            if !ok {
                failures.push("unsubscribe".into());
            }
        }
        Err(e) => {
            println!("[FAIL] UNSUBSCRIBE(NVDA): {e}");
            failures.push(format!("unsubscribe: {e}"));
        }
    }

    // Live streaming capture.
    let (ng, nt, nd, nb) = (
        quote.lock().unwrap().len(),
        trade.lock().unwrap().len(),
        depth.lock().unwrap().len(),
        bar.lock().unwrap().len(),
    );
    if ng + nt + nd + nb > 0 {
        println!("[PASS] LIVE STREAMING: real events received quote={ng} trade={nt} depth={nd} bar={nb}");
    } else {
        println!("[NOT VERIFIED] LIVE STREAMING: no realtime events in window (market closed per spec)");
    }

    // Clean disconnect.
    match client.disconnect().await {
        Ok(s) => println!("[PASS] DISCONNECT: state={}", s.state),
        Err(e) => {
            println!("[FAIL] DISCONNECT: {e}");
            failures.push(format!("disconnect: {e}"));
        }
    }

    assert!(failures.is_empty(), "live probe failures: {failures:?}");
}

const MULTI_SYMBOLS: [&str; 8] = ["SOFI", "NVDA", "PLTR", "AMD", "AAPL", "MSFT", "TSLA", "META"];

#[test]
#[ignore = "developer-only live multi-symbol probe requiring a local signed-in Moomoo OpenD gateway on 127.0.0.1:11111"]
fn multi_symbol_history_probe_live() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime for multi-symbol probe");
    rt.block_on(multi_symbol_history_probe());
}

async fn multi_symbol_history_probe() {
    // Raw evidence for the SOFI historical-data failure: for every symbol print the
    // production path per-request trace (ret/err/ret_msg/KL_COUNT/cursor via client.rs
    // eprintln) plus normalized counts, first/last timestamps, and dup/zero timestamps.
    let addr: std::net::SocketAddr = GATEWAY.parse().expect("static gateway address");
    if std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_err() {
        println!("[SKIP] OpenD gateway not reachable at {GATEWAY}. Start OpenD first; no code failure.");
        return;
    }
    println!("[PROBE] OpenD symbol set: {:?}", MULTI_SYMBOLS);

    let app = tauri::Builder::default()
        .any_thread()
        .build(tauri::generate_context!())
        .expect("failed to build dev Tauri app for the multi-symbol probe");
    let client = Client::new(app.handle().clone());
    let snap = match client.connect().await {
        Ok(s) => s,
        Err(e) => {
            println!("[SKIP] CONNECT failed: {e}");
            return;
        }
    };
    println!(
        "[PROBE] CONNECTED state={} quote_right={} subscribed={:?}",
        snap.state, snap.quote_right, snap.subscribed_symbols
    );

    for sym in MULTI_SYMBOLS {
        println!("===== SYMBOL {sym} =====");
        match client.get_snapshot(sym).await {
            Ok(s) => println!(
                "[SNAP] last_price={:?} daily_bar={} prev_daily={} last_quote={}",
                s.last_trade_price, s.daily_bar.is_some(), s.prev_daily_bar.is_some(), s.last_quote.is_some()
            ),
            Err(e) => println!("[SNAP][ERR] {e}"),
        }
        match client.get_bars(sym).await {
            Ok(b) => {
                for (label, bars) in [("1m", &b.one_minute_bars), ("5m", &b.five_minute_bars), ("D", &b.daily_bars)] {
                    let n = bars.len();
                    let (f, l) = match (bars.first(), bars.last()) {
                        (Some(f), Some(l)) => (utc(f.timestamp), utc(l.timestamp)),
                        _ => ("<none>".to_string(), "<none>".to_string()),
                    };
                    let dup = bars.windows(2).filter(|w| w[0].timestamp == w[1].timestamp).count();
                    let zts = bars.iter().filter(|x| x.timestamp <= 0).count();
                    println!("[BARS] {label} count={n} first={f} last={l} dup_ts={dup} bad_ts={zts}");
                    for b0 in bars.iter().take(2) {
                        println!(
                            "  {label} sample ts={} O={} H={} L={} C={} V={}",
                            utc(b0.timestamp), b0.open, b0.high, b0.low, b0.close, b0.volume
                        );
                    }
                }
            }
            Err(e) => println!("[BARS][ERR] {e}"),
        }
    }

    let _ = client.disconnect().await;
    println!("[PROBE] done");
}