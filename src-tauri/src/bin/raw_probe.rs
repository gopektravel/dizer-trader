//! Developer-only RAW wire probe against a live local Moomoo OpenD gateway.
//!
//! Speaks the moomoo/MFTP frame protocol directly over TCP — NOT through the
//! production `moomoo::client::Client` — to capture exactly what OpenD sends
//! during the CURRENT market session WITHOUT any app-side interpretation,
//! subscription grouping, or filtering. Raw evidence for:
//!   - Which session OpenD reports (GetGlobalState `market_us`).
//!   - Whether QOT_SUB / snapshot / GetKL return ret=0 with ret_msg.
//!   - Whether OpenD streams BASIC_QOT / TICKER / ORDER_BOOK / KL pushes NOW.
//!   - Provider timestamps vs local receive timestamps per event.
//!   - Raw ORDER_BOOK best bid/ask (both ends of each side are printed).
//!   - Latest pushed 1m bar timestamp from OpenD.
//!
//! Run:
//!   cargo run --manifest-path src-tauri/Cargo.toml --bin raw_probe
//!
//! Prerequisites (not code failures):
//!   - Moomoo OpenD listening on 127.0.0.1:11111, signed in with quote access.
//!
//! Read-only: subscribes and observes market data pushes; no trading calls.

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri_app_lib::protocol as proto;
use proto::{Security, market, sub_type, kl_type, proto_id};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const GATEWAY: &str = "127.0.0.1:11111";
const LISTEN_SECS: u64 = 10;
const SYMBOLS: &[&str] = &["NVDA", "AAPL", "MSFT", "TSLA", "SOFI"];

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn utc(ms: f64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms as i64)
        .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
        .unwrap_or_else(|| format!("<invalid:{ms}>"))
}

fn utc_i64(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
        .unwrap_or_else(|| format!("<invalid:{ms}>"))
}

/// Provider timestamps in this protocol (BasicQot.update_timestamp,
/// KLine.timestamp, OrderBook.svr_recv_time_timestamp, Ticker.timestamp) are
/// epoch SECONDS, not milliseconds.
fn utc_s(seconds: f64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp(seconds as i64, 0)
        .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string())
        .unwrap_or_else(|| format!("<invalid:{seconds}>"))
}

#[derive(Default)]
struct Tally {
    by_kind: HashMap<String, usize>,
    best_bid0: Option<(f64, i64)>,
    best_bid_n: Option<(f64, i64)>,
    best_ask0: Option<(f64, i64)>,
    best_ask_n: Option<(f64, i64)>,
    last_book_svr_ts: Option<f64>,
    last_kl1_ts: Option<f64>,
    last_qot_ts: Option<f64>,
}

struct Probe {
    stream: TcpStream,
    buf: Vec<u8>,
    serial: u32,
    ka_period: Duration,
    tally: HashMap<String, Tally>,
}

impl Probe {
    async fn send(&mut self, id: u32, body: Vec<u8>) -> io::Result<u32> {
        let s = self.serial;
        self.serial = self.serial.wrapping_add(1);
        let frame = proto::build_frame(id, s, &body);
        self.stream.write_all(&frame).await?;
        Ok(s)
    }

    async fn read_frame(&mut self) -> io::Result<Option<proto::Frame>> {
        let mut scratch = [0u8; 4096];
        loop {
            if let Some((frame, used)) = proto::parse_frame(&self.buf)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("frame parse error {e:?}")))?
            {
                self.buf.drain(..used);
                return Ok(Some(frame));
            }
            let n = self.stream.read(&mut scratch).await?;
            if n == 0 {
                return Ok(None);
            }
            self.buf.extend_from_slice(&scratch[..n]);
        }
    }

    /// Send a request with serial `s` and consume frames until the matching
    /// response. Push frames (serial 0) that arrive in between are logged so
    /// NOTHING OpenD sends is dropped from the raw capture.
    async fn request(&mut self, id: u32, body: Vec<u8>) -> Result<proto::RspEnvelope, String> {
        let s = self.send(id, body).await.map_err(|e| e.to_string())?;
        loop {
            let frame = self
                .read_frame()
                .await
                .map_err(|e| e.to_string())?
                .ok_or("connection closed while awaiting response")?;
            if frame.serial_no == s {
                return proto::parse_response_envelope(&frame.body)
                    .map_err(|e| format!("bad response envelope: {e}"));
            }
            // OpenD stamps push frames with server-side serials (not 0), so any
            // non-matching frame here is a genuine push — capture it, never drop it.
            self.handle(frame).await;
            continue;
        }
    }

    async fn handle(&mut self, frame: proto::Frame) {
        let local = now_ms();
        match frame.proto_id {
            proto_id::KEEP_ALIVE => {}
            proto_id::NOTIFY => {
                if let Ok(env) = proto::parse_response_envelope(&frame.body) {
                    println!(
                        "[PUSH:NOTIFY] local={} ret_type={} ret_msg={:?} err_code={}",
                        utc_i64(local),
                        env.ret_type,
                        env.ret_msg,
                        env.err_code
                    );
                }
            }
            proto_id::QOT_UPDATE_BASIC_QOT => {
                if let Ok(s2c) = proto::parse_basic_qot_list_s2c(&frame.body) {
                    for q in s2c.qots {
                        let symbol = proto::security_symbol(&q.security);
                        let t = self.tally.entry(symbol.clone()).or_default();
                        *t.by_kind.entry("L1".to_string()).or_insert(0) += 1;
                        t.last_qot_ts = Some(q.update_timestamp);
                        println!(
                            "[PUSH:L1] {} local={} provider={} cur={} pre={:?} after={:?} vol={} update_time={}",
                            symbol,
                            utc_i64(local),
                            utc_s(q.update_timestamp),
                            q.cur_price,
                            q.pre_market_price,
                            q.after_market_price,
                            q.volume,
                            q.update_time
                        );
                    }
                } else {
                    println!("[WARN] L1 push body unparseable len={}", frame.body.len());
                }
            }
            proto_id::QOT_UPDATE_TICKER => {
                if let Ok(s2c) = proto::parse_ticker_s2c(&frame.body) {
                    let symbol = proto::security_symbol(&s2c.security);
                    let t = self.tally.entry(symbol.clone()).or_default();
                    *t.by_kind.entry("TICK".to_string()).or_insert(0) += 1;
                    for tk in s2c.tickers.iter().take(3) {
                        println!(
                            "[PUSH:TICK] {} local={} provider={} price={} vol={} type={:?} seq={}",
                            symbol,
                            utc_i64(local),
                            utc_s(tk.timestamp),
                            tk.price,
                            tk.volume,
                            proto::ticker_type_name(tk.ticker_type),
                            tk.sequence
                        );
                    }
                    if s2c.tickers.len() > 3 {
                        println!("[PUSH:TICK] {} … +{} more", symbol, s2c.tickers.len() - 3);
                    }
                }
            }
            proto_id::QOT_UPDATE_ORDER_BOOK => {
                if let Ok(s2c) = proto::parse_order_book_s2c(&frame.body) {
                    let symbol = proto::security_symbol(&s2c.security);
                    let t = self.tally.entry(symbol.clone()).or_default();
                    *t.by_kind.entry("L2".to_string()).or_insert(0) += 1;
                    t.last_book_svr_ts = Some(s2c.svr_recv_time_timestamp);
                    if let Some(a) = s2c.asks.first() {
                        t.best_ask0 = Some((a.price, a.volume));
                    }
                    if let Some(a) = s2c.asks.last() {
                        t.best_ask_n = Some((a.price, a.volume));
                    }
                    if let Some(b) = s2c.bids.first() {
                        t.best_bid0 = Some((b.price, b.volume));
                    }
                    if let Some(b) = s2c.bids.last() {
                        t.best_bid_n = Some((b.price, b.volume));
                    }
                    let side = |v: &[proto::OrderBook]| {
                        v.iter()
                            .map(|x| format!("{}(x{})", x.price, x.volume))
                            .collect::<Vec<_>>()
                            .join(" ")
                    };
                    println!(
                        "[PUSH:L2] {} local={} provider={} bids={} asks={}",
                        symbol,
                        utc_i64(local),
                        utc_s(s2c.svr_recv_time_timestamp),
                        s2c.bids.len(),
                        s2c.asks.len()
                    );
                    if !s2c.bids.is_empty() {
                        println!("[PUSH:L2]   {} bid=> {}", symbol, side(&s2c.bids));
                    }
                    if !s2c.asks.is_empty() {
                        println!("[PUSH:L2]   {} ask=> {}", symbol, side(&s2c.asks));
                    }
                } else {
                    println!("[WARN] L2 push body unparseable len={}", frame.body.len());
                }
            }
            proto_id::QOT_UPDATE_KL => {
                if let Ok(s2c) = proto::parse_kl_update_s2c(&frame.body) {
                    let symbol = proto::security_symbol(&s2c.security);
                    let tf = if s2c.kl_type == kl_type::DAY {
                        "D"
                    } else if s2c.kl_type == kl_type::_5_MIN {
                        "5m"
                    } else {
                        "1m"
                    };
                    let key = format!("KL{tf}");
                    let t = self.tally.entry(symbol.clone()).or_default();
                    if tf == "1m" {
                        for kl in s2c.kls.iter() {
                            if !kl.is_blank && kl.timestamp > 0.0 {
                                t.last_kl1_ts = Some(kl.timestamp);
                            }
                        }
                    }
                    for kl in s2c.kls.iter() {
                        *t.by_kind.entry(key.clone()).or_insert(0) += 1;
                        println!(
                            "[PUSH:KL:{tf}] {} local={} bar_ts={} O={} H={} L={} C={} V={} blank={}",
                            symbol,
                            utc_i64(local),
                            utc_s(kl.timestamp),
                            kl.open_price,
                            kl.high_price,
                            kl.low_price,
                            kl.close_price,
                            kl.volume,
                            kl.is_blank
                        );
                    }
                }
            }
            _ => {
                println!(
                    "[PUSH:?] proto_id={} serial={} len={}",
                    frame.proto_id,
                    frame.serial_no,
                    frame.body.len()
                );
            }
        }
    }
}

#[tokio::main]
async fn main() {
    let addr: SocketAddr = match GATEWAY.parse() {
        Ok(a) => a,
        Err(e) => {
            println!("bad gateway address {GATEWAY}: {e}");
            return;
        }
    };
    if std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_err() {
        println!("[SKIP] OpenD gateway not reachable at {GATEWAY}. Start OpenD first; no code failure.");
        return;
    }
    let stream = match TcpStream::connect(addr).await {
        Ok(s) => s,
        Err(e) => {
            println!("[FAIL] TCP connect: {e}");
            return;
        }
    };
    println!("[RAW] connected to OpenD {GATEWAY}");
    println!("[RAW] local monotime base: system UTC now = {}", utc_i64(now_ms()));
    println!("[RAW] OpenD session phase (below) is authoritative, not the wall clock.");

    let mut p = Probe {
        stream,
        buf: Vec::new(),
        serial: 1,
        ka_period: Duration::from_secs(5),
        tally: HashMap::new(),
    };

    // Handshake.
    let env = match p
        .request(
            proto_id::INIT_CONNECT,
            proto::encode_init_connect(proto::CLIENT_ID, proto::CLIENT_VERSION, true, proto::PROTO_FMT_PROTOBUF as i64),
        )
        .await
    {
        Ok(e) => e,
        Err(e) => {
            println!("[FAIL] INIT_CONNECT: {e}");
            return;
        }
    };
    println!(
        "[INIT] ret_type={} ret_msg={:?} err_code={}",
        env.ret_type, env.ret_msg, env.err_code
    );
    if env.ret_type != 0 {
        println!("[FAIL] handshake rejected by OpenD (see ret above). Aborting.");
        return;
    }
    if let Some(info) = env.s2c.as_deref().and_then(|s| proto::parse_init_connect_s2c(s).ok()) {
        let ka = if info.keep_alive_interval > 0 {
            Duration::from_secs((info.keep_alive_interval as u64) / 2).max(Duration::from_secs(5))
        } else {
            Duration::from_secs(5)
        };
        p.ka_period = ka;
        println!(
            "[INIT] server_ver={} keep_alive_interval={}s -> probe keepalive every {}s",
            info.server_ver,
            info.keep_alive_interval,
            ka.as_secs()
        );
    }

    // Global state — which session does OpenD actually report?
    let env = match p.request(proto_id::GET_GLOBAL_STATE, proto::encode_get_global_state(0)).await {
        Ok(e) => e,
        Err(e) => {
            println!("[FAIL] GET_GLOBAL_STATE: {e}");
            return;
        }
    };
    println!(
        "[GS] ret_type={} ret_msg={:?} err_code={}",
        env.ret_type, env.ret_msg, env.err_code
    );
    if let Some(gs) = env.s2c.as_deref().and_then(|s| proto::parse_global_state_s2c(s).ok()) {
        println!(
            "[GS] market_us={} session={} server_time_ms={} qot_logined={} trd_logined={} qot_svr_ip={:?}",
            gs.market_us,
            proto::session_phase_from_us_state(gs.market_us),
            utc_i64(gs.time_ms),
            gs.qot_logined,
            gs.trd_logined,
            gs.qot_svr_ip_addr
        );
    }

    // Existing subscription inventory.
    let env = match p.request(proto_id::QOT_GET_SUB_INFO, proto::encode_get_sub_info()).await {
        Ok(e) => e,
        Err(e) => {
            println!("[FAIL] GET_SUB_INFO: {e}");
            return;
        }
    };
    if let Some(si) = env.s2c.as_deref().and_then(|s| proto::parse_sub_info_s2c(s).ok()) {
        println!(
            "[SUBS] own_sub_types={:?} used_quota={} remain_quota={}",
            si.own_sub_types, si.total_used_quota, si.remain_quota
        );
    }

    let secs: Vec<Security> = SYMBOLS.iter().map(|s| Security { market: market::US, code: s.to_string() }).collect();

    for sec in &secs {
        println!("===== SYMBOL {} =====", sec.code);

        let env = match p
            .request(proto_id::QOT_GET_SECURITY_SNAPSHOT, proto::encode_get_security_snapshot(&[sec.clone()]))
            .await
        {
            Ok(e) => e,
            Err(e) => {
                println!("[FAIL] SNAPSHOT({}): {e}", sec.code);
                continue;
            }
        };
        println!(
            "[SNAP] {} ret_type={} ret_msg={:?} err_code={}",
            sec.code, env.ret_type, env.ret_msg, env.err_code
        );
        if let Some(list) = env.s2c.as_deref().and_then(|s| proto::parse_snapshot_list_s2c(s).ok()) {
            for s in list.snapshots {
                let symbol = proto::security_symbol(&s.security);
                let t = p.tally.entry(symbol.clone()).or_default();
                *t.by_kind.entry("SNAP".to_string()).or_insert(0) += 1;
                println!(
                    "[SNAP] {} cur={} bid={}(x{}) ask={}(x{}) high={} low={} last_close={} vol={} ts={}",
                    symbol,
                    s.cur_price,
                    s.bid_price,
                    s.bid_vol,
                    s.ask_price,
                    s.ask_vol,
                    s.high_price,
                    s.low_price,
                    s.last_close_price,
                    s.volume,
                    utc_s(s.update_timestamp)
                );
            }
        }

        let env = match p
            .request(
                proto_id::QOT_SUB,
                proto::encode_qot_sub(&[sec.clone()], &[sub_type::BASIC, sub_type::TICKER], true, true, true),
            )
            .await
        {
            Ok(e) => e,
            Err(e) => {
                println!("[FAIL] SUB:L1({}): {e}", sec.code);
                continue;
            }
        };
        println!(
            "[SUB:L1] {} ret_type={} ret_msg={:?} err_code={}",
            sec.code, env.ret_type, env.ret_msg, env.err_code
        );

        let env = match p
            .request(
                proto_id::QOT_SUB,
                proto::encode_qot_sub(&[sec.clone()], &[sub_type::ORDER_BOOK], true, true, true),
            )
            .await
        {
            Ok(e) => e,
            Err(e) => {
                println!("[FAIL] SUB:L2({}): {e}", sec.code);
                continue;
            }
        };
        println!(
            "[SUB:L2] {} ret_type={} ret_msg={:?} err_code={}",
            sec.code, env.ret_type, env.ret_msg, env.err_code
        );

        let env = match p
            .request(
                proto_id::QOT_SUB,
                proto::encode_qot_sub(&[sec.clone()], &[sub_type::KL_1_MIN, sub_type::KL_5_MIN, sub_type::KL_DAY], true, true, true),
            )
            .await
        {
            Ok(e) => e,
            Err(e) => {
                println!("[FAIL] SUB:KL({}): {e}", sec.code);
                continue;
            }
        };
        println!(
            "[SUB:KL] {} ret_type={} ret_msg={:?} err_code={}",
            sec.code, env.ret_type, env.ret_msg, env.err_code
        );

        let env = match p.request(proto_id::QOT_GET_KL, proto::encode_get_kl(sec, kl_type::_1_MIN, 6)).await {
            Ok(e) => e,
            Err(e) => {
                println!("[FAIL] GETKL:1m({}): {e}", sec.code);
                continue;
            }
        };
        println!(
            "[GETKL:1m] {} ret_type={} ret_msg={:?} err_code={}",
            sec.code, env.ret_type, env.ret_msg, env.err_code
        );
if let Some(kl) = env.s2c.as_deref().and_then(|s| proto::parse_kl_s2c(s).ok()) {
            println!("[GETKL:1m] {} bars={}", sec.code, kl.kls.len());
            for k in kl.kls.iter() {
                println!(
                    "  bar time=\"{}\" raw_ts={} ms={} sec={} O={} H={} L={} C={} V={} blank={}",
                    k.time,
                    k.timestamp,
                    utc(k.timestamp),
                    utc_s(k.timestamp),
                    k.open_price,
                    k.high_price,
                    k.low_price,
                    k.close_price,
                    k.volume,
                    k.is_blank
                );
            }
        }
    }

    // Listen window.
    println!("===== LISTENING {}s (keepalive every {}s) =====", LISTEN_SECS, p.ka_period.as_secs());
    let mut ka_timer = tokio::time::interval(p.ka_period);
    ka_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ka_timer.tick().await;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(LISTEN_SECS) {
        tokio::select! {
            _ = ka_timer.tick() => {
                let body = proto::encode_keep_alive(now_ms());
                if let Err(e) = p.send(proto_id::KEEP_ALIVE, body).await {
                    println!("[ERR] keepalive send: {e}");
                    break;
                }
            }
            res = p.read_frame() => {
                match res {
                    Ok(Some(f)) => p.handle(f).await,
                    Ok(None) => {
                        println!("[CLOSE] server closed the connection");
                        break;
                    }
                    Err(e) => {
                        println!("[ERR] read: {e}");
                        break;
                    }
                }
            }
        }
    }

    // Summary.
    println!("\n===== SUMMARY (raw OpenD evidence during listen window) =====");
    for sec in &secs {
        match p.tally.get(&sec.code) {
            Some(t) => {
                let mut kinds: Vec<(&String, &usize)> = t.by_kind.iter().collect();
                kinds.sort_by(|a, b| a.0.cmp(b.0));
                let rendered = kinds
                    .iter()
                    .map(|(k, c)| format!("{k}={c}"))
                    .collect::<Vec<_>>()
                    .join(" ");
                println!("{}: {}", sec.code, rendered);
                if let (Some((p0, s0)), Some((pn, sn))) = (t.best_bid0, t.best_bid_n) {
                    println!("   bids first={p0}(x{s0}) last={pn}(x{sn})");
                }
                if let (Some((p0, s0)), Some((pn, sn))) = (t.best_ask0, t.best_ask_n) {
                    println!("   asks first={p0}(x{s0}) last={pn}(x{sn})");
                }
                if let Some(ts) = t.last_book_svr_ts {
                    println!("   last L2 provider_ts={}", utc_s(ts));
                }
                if let Some(ts) = t.last_kl1_ts {
                    println!("   latest 1m bar ts={}", utc_s(ts));
                }
                if let Some(ts) = t.last_qot_ts {
                    println!("   latest L1 qot provider_ts={}", utc_s(ts));
                }
            }
            None => println!("{}: NO EVENTS", sec.code),
        }
    }
}