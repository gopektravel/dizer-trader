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

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::net::SocketAddr;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{Datelike, TimeZone, Timelike};
use tauri_app_lib::protocol as proto;
use proto::{Security, market, sub_type, kl_type, proto_id};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const GATEWAY: &str = "127.0.0.1:11111";
const LISTEN_SECS: u64 = 60;
const DEFAULT_SYMBOLS: &[&str] = &["SPY"];

/// Integrity audit: symbols from argv, listen window from `RAW_LISTEN_SECS` (default 60).
/// Defaults are byte-for-byte the previous behaviour, so existing invocations are unchanged.
fn probe_symbols() -> Vec<String> {
    let from_argv: Vec<String> = std::env::args()
        .skip(1)
        .map(|s| s.trim().trim_start_matches('-').to_uppercase())
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-'))
        .collect();
    if from_argv.is_empty() {
        DEFAULT_SYMBOLS.iter().map(|s| s.to_string()).collect()
    } else {
        from_argv
    }
}

fn probe_listen_secs() -> u64 {
    std::env::var("RAW_LISTEN_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(LISTEN_SECS)
}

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

fn eastern_offset_seconds(ts: chrono::DateTime<chrono::Utc>) -> i64 {
    let year = ts.year();
    let march = chrono::NaiveDate::from_ymd_opt(year, 3, 1).unwrap();
    let november = chrono::NaiveDate::from_ymd_opt(year, 11, 1).unwrap();
    let nth_weekday = |first: chrono::NaiveDate, nth: u32, weekday: chrono::Weekday| -> u32 {
        let first_match = 1
            + (7 - first.weekday().num_days_from_monday() as i32
                + weekday.num_days_from_monday() as i32)
                % 7;
        first_match as u32 + (nth - 1) * 7
    };
    let start = chrono::Utc
        .with_ymd_and_hms(year, 3, nth_weekday(march, 2, chrono::Weekday::Sun), 7, 0, 0)
        .single()
        .unwrap();
    let end = chrono::Utc
        .with_ymd_and_hms(year, 11, nth_weekday(november, 1, chrono::Weekday::Sun), 6, 0, 0)
        .single()
        .unwrap();
    if ts >= start && ts < end { 4 * 3600 } else { 5 * 3600 }
}

fn et_string(ts: chrono::DateTime<chrono::Utc>) -> String {
    (ts - chrono::Duration::seconds(eastern_offset_seconds(ts)))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string()
}

#[derive(Default)]
struct Tally {
    by_kind: HashMap<String, usize>,
    first_by_kind: HashMap<String, f64>,
    latest_by_kind: HashMap<String, f64>,
    best_bid0: Option<(f64, i64)>,
    best_bid_n: Option<(f64, i64)>,
    best_ask0: Option<(f64, i64)>,
    best_ask_n: Option<(f64, i64)>,
    last_book_svr_ts: Option<f64>,
    last_kl1_ts: Option<f64>,
    last_qot_ts: Option<f64>,
    raw_book_ordered_updates: usize,
    raw_book_updates: usize,
    latest_best_bid: Option<(f64, i64)>,
    latest_best_ask: Option<(f64, i64)>,
    latest_book_uncrossed: bool,
}

impl Tally {
    fn record(&mut self, kind: &str, provider_ts: f64, amount: usize) {
        *self.by_kind.entry(kind.to_string()).or_insert(0) += amount;
        if provider_ts > 0.0 {
            self.first_by_kind.entry(kind.to_string()).or_insert(provider_ts);
            self.latest_by_kind.insert(kind.to_string(), provider_ts);
        }
    }

    fn record_range(&mut self, kind: &str, first_ts: f64, latest_ts: f64, amount: usize) {
        *self.by_kind.entry(kind.to_string()).or_insert(0) += amount;
        if first_ts > 0.0 {
            self.first_by_kind.entry(kind.to_string()).or_insert(first_ts);
        }
        if latest_ts > 0.0 {
            self.latest_by_kind.insert(kind.to_string(), latest_ts);
        }
    }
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

    async fn history_1m(
        &mut self,
        sec: &Security,
        begin: &str,
        end: &str,
    ) -> Result<Vec<proto::KLine>, String> {
        let mut cursor = begin.to_string();
        let mut all = Vec::new();
        for _ in 0..12 {
            let env = self
                .request(
                    proto_id::QOT_REQUEST_HISTORY_KL,
                    proto::encode_request_history_kl(sec, kl_type::_1_MIN, &cursor, end, 800, true, 0),
                )
                .await?;
            if env.ret_type != 0 {
                return Err(format!("ret={} msg={:?}", env.ret_type, env.ret_msg));
            }
            let payload = env.s2c.as_deref().ok_or("history response missing s2c")?;
            let page = proto::parse_kl_s2c(payload).map_err(|e| e.to_string())?;
            let got = page.kls.len();
            let next = page
                .kls
                .iter()
                .filter_map(|k| chrono::NaiveDateTime::parse_from_str(&k.time, "%Y-%m-%d %H:%M:%S").ok())
                .max()
                .map(|dt| (dt + chrono::Duration::minutes(1)).format("%Y-%m-%d %H:%M:%S").to_string());
            all.extend(page.kls.into_iter().filter(|k| !k.is_blank && k.timestamp > 0.0));
            if got == 0 {
                break;
            }
            match next {
                Some(next) if next > cursor && next.as_str() <= end => cursor = next,
                _ => break,
            }
        }
        all.sort_by(|a, b| a.timestamp.total_cmp(&b.timestamp));
        all.dedup_by_key(|k| k.timestamp as i64);
        Ok(all)
    }

    async fn handle(&mut self, frame: proto::Frame) {
        let local = now_ms();
        // The official Qot_Update*.proto definitions wrap every push in the
        // standard Response envelope. Field 4 is the actual S2C market payload.
        let push_s2c = || {
            proto::parse_response_envelope(&frame.body)
                .ok()
                .filter(|env| env.ret_type == 0)
                .and_then(|env| env.s2c)
        };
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
                if let Some(payload) = push_s2c() {
                  if let Ok(s2c) = proto::parse_basic_qot_list_s2c(&payload) {
                    for q in s2c.qots {
                        let symbol = proto::security_symbol(&q.security);
                        let t = self.tally.entry(symbol.clone()).or_default();
                        t.record("L1", q.update_timestamp, 1);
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
                  }
                } else {
                    println!("[WARN] L1 push body unparseable len={}", frame.body.len());
                }
            }
            proto_id::QOT_UPDATE_TICKER => {
                if let Some(payload) = push_s2c() {
                  if let Ok(s2c) = proto::parse_ticker_s2c(&payload) {
                    let symbol = proto::security_symbol(&s2c.security);
                    let t = self.tally.entry(symbol.clone()).or_default();
                    let first = s2c.tickers.first().map(|x| x.timestamp).unwrap_or_default();
                    let latest = s2c.tickers.last().map(|x| x.timestamp).unwrap_or_default();
                    t.record_range("TICK", first, latest, s2c.tickers.len());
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
            }
            proto_id::QOT_UPDATE_ORDER_BOOK => {
                if let Some(payload) = push_s2c() {
                  if let Ok(s2c) = proto::parse_order_book_s2c(&payload) {
                    let symbol = proto::security_symbol(&s2c.security);
                    let t = self.tally.entry(symbol.clone()).or_default();
                    t.record("L2", s2c.svr_recv_time_timestamp, 1);
                    t.last_book_svr_ts = Some(s2c.svr_recv_time_timestamp);
                    let bids_sorted = s2c.bids.windows(2).all(|w| w[0].price >= w[1].price);
                    let asks_sorted = s2c.asks.windows(2).all(|w| w[0].price <= w[1].price);
                    t.raw_book_updates += 1;
                    if bids_sorted && asks_sorted { t.raw_book_ordered_updates += 1; }
                    if let Some(a) = s2c.asks.first() {
                        t.best_ask0 = Some((a.price, a.volume));
                        t.latest_best_ask = Some((a.price, a.volume));
                    }
                    if let Some(a) = s2c.asks.last() {
                        t.best_ask_n = Some((a.price, a.volume));
                    }
                    if let Some(b) = s2c.bids.first() {
                        t.best_bid0 = Some((b.price, b.volume));
                        t.latest_best_bid = Some((b.price, b.volume));
                    }
                    if let Some(b) = s2c.bids.last() {
                        t.best_bid_n = Some((b.price, b.volume));
                    }
                    t.latest_book_uncrossed = match (t.latest_best_bid, t.latest_best_ask) {
                        (Some((bid, _)), Some((ask, _))) => bid < ask,
                        _ => false,
                    };
                    let side = |v: &[proto::OrderBook]| {
                        v.iter()
                            .take(10)
                            .map(|x| format!("{}(x{})", x.price, x.volume))
                            .collect::<Vec<_>>()
                            .join(" ")
                    };
                    if t.raw_book_updates <= 2 || t.raw_book_updates % 25 == 0 {
                        println!(
                            "[PUSH:L2] {} local={} provider={} bids={} asks={} sorted={} uncrossed={}",
                            symbol,
                            utc_i64(local),
                            utc_s(s2c.svr_recv_time_timestamp),
                            s2c.bids.len(),
                            s2c.asks.len(),
                            bids_sorted && asks_sorted,
                            t.latest_book_uncrossed
                        );
                        if !s2c.bids.is_empty() {
                            println!("[PUSH:L2]   {} bid=> {}", symbol, side(&s2c.bids));
                        }
                        if !s2c.asks.is_empty() {
                            println!("[PUSH:L2]   {} ask=> {}", symbol, side(&s2c.asks));
                        }
                    }
                  }
                } else {
                    println!("[WARN] L2 push body unparseable len={}", frame.body.len());
                }
            }
            proto_id::QOT_UPDATE_KL => {
                if let Some(payload) = push_s2c() {
                  if let Ok(s2c) = proto::parse_kl_update_s2c(&payload) {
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
                    let latest = s2c.kls.iter().map(|x| x.timestamp).fold(0.0, f64::max);
                    t.record(&key, latest, s2c.kls.len());
                    if tf == "1m" {
                        for kl in s2c.kls.iter() {
                            if !kl.is_blank && kl.timestamp > 0.0 {
                                t.last_kl1_ts = Some(kl.timestamp);
                            }
                        }
                    }
                    for kl in s2c.kls.iter() {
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

fn report_extended_history(symbol: &str, bars: &[proto::KLine]) {
    let parsed = bars
        .iter()
        .filter_map(|bar| {
            chrono::NaiveDateTime::parse_from_str(&bar.time, "%Y-%m-%d %H:%M:%S")
                .ok()
                .map(|dt| (dt, bar))
        })
        .collect::<Vec<_>>();
    let Some(latest_day) = parsed.iter().map(|(dt, _)| dt.date()).max() else {
        println!("[HIST:1m] {symbol} no parseable bars");
        return;
    };
    println!(
        "[HIST:1m:SPAN] {symbol} bars={} first={} last={}",
        parsed.len(),
        parsed.first().map(|(dt, _)| dt.format("%Y-%m-%d %H:%M:%S ET").to_string()).unwrap_or_default(),
        parsed.last().map(|(dt, _)| dt.format("%Y-%m-%d %H:%M:%S ET").to_string()).unwrap_or_default()
    );
    let day = parsed
        .iter()
        .filter(|(dt, _)| dt.date() == latest_day)
        .collect::<Vec<_>>();
    let mut hourly = BTreeMap::<u32, usize>::new();
    let mut pre = 0usize;
    let mut rth = 0usize;
    let mut ath = 0usize;
    for (dt, _) in &day {
        let minute = dt.hour() * 60 + dt.minute();
        if (240..1200).contains(&minute) {
            *hourly.entry(dt.hour()).or_insert(0) += 1;
        }
        if (240..570).contains(&minute) {
            pre += 1;
        } else if (570..960).contains(&minute) {
            rth += 1;
        } else if (960..1200).contains(&minute) {
            ath += 1;
        }
    }
    let hours = (4..20)
        .map(|h| format!("{h:02}={}", hourly.get(&h).copied().unwrap_or(0)))
        .collect::<Vec<_>>()
        .join(" ");
    println!(
        "[HIST:1m] {symbol} total={} latest_day={} day_count={} first={} last={} PRE={} RTH={} ATH={}",
        bars.len(),
        latest_day,
        day.len(),
        day.first().map(|(dt, _)| dt.format("%Y-%m-%d %H:%M:%S ET").to_string()).unwrap_or_default(),
        day.last().map(|(dt, _)| dt.format("%Y-%m-%d %H:%M:%S ET").to_string()).unwrap_or_default(),
        pre,
        rth,
        ath
    );
    println!("[HIST:1m:HOURS] {hours}");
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
    let mut qot_logined = false;
    if let Some(gs) = env.s2c.as_deref().and_then(|s| proto::parse_global_state_s2c(s).ok()) {
        qot_logined = gs.qot_logined;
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
    if !qot_logined {
        println!("[FAIL] qot_logined=false; Gate 1 failed, aborting data tests");
        return;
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

    let symbols: Vec<String> = probe_symbols();
    let secs: Vec<Security> = symbols.iter().map(|s| Security { market: market::US, code: s.clone() }).collect();
    println!("[RAW] symbols={symbols:?} listen_secs={}", probe_listen_secs());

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

        let now = chrono::Utc::now();
        let begin = et_string(now - chrono::Duration::days(7))
            .split(' ')
            .next()
            .map(|d| format!("{d} 04:00:00"))
            .unwrap();
        let end = et_string(now);
        match p.history_1m(sec, &begin, &end).await {
            Ok(bars) => report_extended_history(&sec.code, &bars),
            Err(e) => println!("[FAIL] HISTORY:1m({}): {e}", sec.code),
        }

        let env = match p
            .request(
                proto_id::QOT_SUB,
                proto::encode_qot_sub(&[sec.clone()], &[sub_type::BASIC], true, true, true),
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
                proto::encode_qot_sub(&[sec.clone()], &[sub_type::TICKER], true, true, true),
            )
            .await
        {
            Ok(e) => e,
            Err(e) => {
                println!("[FAIL] SUB:T&S({}): {e}", sec.code);
                continue;
            }
        };
        println!(
            "[SUB:T&S] {} ret_type={} ret_msg={:?} err_code={}",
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
                proto::encode_qot_sub(&[sec.clone()], &[sub_type::KL_1_MIN, sub_type::KL_DAY], true, true, true),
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

        let env = match p.request(proto_id::QOT_GET_KL, proto::encode_get_kl(sec, kl_type::DAY, 10)).await {
            Ok(e) => e,
            Err(e) => {
                println!("[FAIL] GETKL:DAY({}): {e}", sec.code);
                continue;
            }
        };
        println!("[GETKL:DAY] {} ret_type={} ret_msg={:?} err_code={}", sec.code, env.ret_type, env.ret_msg, env.err_code);
        if let Some(kl) = env.s2c.as_deref().and_then(|s| proto::parse_kl_s2c(s).ok()) {
            println!(
                "[GETKL:DAY] {} bars={} first={} last={} latest_OHLC={:?}",
                sec.code,
                kl.kls.len(),
                kl.kls.first().map(|x| x.time.as_str()).unwrap_or(""),
                kl.kls.last().map(|x| x.time.as_str()).unwrap_or(""),
                kl.kls.last().map(|x| (x.open_price, x.high_price, x.low_price, x.close_price, x.volume))
            );
        }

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
    let listen_secs = probe_listen_secs();
    println!("===== LISTENING {}s (keepalive every {}s) =====", listen_secs, p.ka_period.as_secs());
    let baseline = p
        .tally
        .iter()
        .map(|(symbol, tally)| (symbol.clone(), tally.by_kind.clone()))
        .collect::<HashMap<_, _>>();
    for tally in p.tally.values_mut() {
        tally.first_by_kind.clear();
        tally.latest_by_kind.clear();
    }
    let mut ka_timer = tokio::time::interval(p.ka_period);
    ka_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ka_timer.tick().await;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(listen_secs) {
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
                for kind in ["L1", "TICK", "L2", "KL1m", "KLD"] {
                    let before = baseline
                        .get(&sec.code)
                        .and_then(|m| m.get(kind))
                        .copied()
                        .unwrap_or(0);
                    let count = t.by_kind.get(kind).copied().unwrap_or(0).saturating_sub(before);
                    let rate = count as f64 / listen_secs as f64;
                    let first = if count > 0 { t.first_by_kind.get(kind).copied().map(utc_s).unwrap_or_else(|| "none".into()) } else { "none".into() };
                    let latest = if count > 0 { t.latest_by_kind.get(kind).copied().map(utc_s).unwrap_or_else(|| "none".into()) } else { "none".into() };
                    println!("   WINDOW60 {kind}: count={count} rate={rate:.3}/s first_provider={first} latest_provider={latest}");
                }
                if let (Some((p0, s0)), Some((pn, sn))) = (t.best_bid0, t.best_bid_n) {
                    println!("   bids first={p0}(x{s0}) last={pn}(x{sn})");
                }
                if let (Some((p0, s0)), Some((pn, sn))) = (t.best_ask0, t.best_ask_n) {
                    println!("   asks first={p0}(x{s0}) last={pn}(x{sn})");
                }
                if let Some(ts) = t.last_book_svr_ts {
                    let age = now_ms() as f64 / 1000.0 - ts;
                    println!("   last L2 provider_ts={} age_seconds={age:.3} sorted_updates={}/{} latest_uncrossed={} latest_best_bid={:?} latest_best_ask={:?}", utc_s(ts), t.raw_book_ordered_updates, t.raw_book_updates, t.latest_book_uncrossed, t.latest_best_bid, t.latest_best_ask);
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
