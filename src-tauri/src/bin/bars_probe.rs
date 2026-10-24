//! Developer-only LIVE probe: what does each provider ACTUALLY return for real
//! 1-minute extended-hours bars over the recent trading days?
//!
//! Measures the three production code paths EXACTLY:
//!   - Moomoo/OpenD: raw MTAP RequestHistoryKL (1_MIN) paged like
//!     `moomoo::client::Client::history_kl_1m` (page 800, cursor = newest+60s,
//!     keep LATEST `total_limit`), over the app's FAST (3-day) and DEEP (21-day)
//!     windows with the app's limit (10_000).
//!   - Alpaca: `AlpacaClient::get_bars(sym, "1Min", start, end, limit)` — the exact
//!     REST path `alpaca_get_bars` uses (pagination + sort=asc + adjustment=raw + feed).
//!   - Webull: `WebullClient::get_bars_with_count(sym, 1200)` — the exact count-based
//!     path `webull_get_bars` uses (WEBULL_BARS_MAX_COUNT).
//!
//! Output: per provider/symbol/window — payload size, first/last real bar in ET,
//! 04:00-09:30 / 09:30-16:00 / 16:00-20:00 ET counts, per-trading-day session counts,
//! earliest premarket bar, and hour-presence (04/05/06/07/08/09 ET) on the last
//! trading day present. Also prints the raw OpenD KLine `time` strings for the first
//! and last bars so the provider's own label vs converted ET is on the record.
//!
//! Run (dotenv loads ALPACA_*/WEBULL_* from the project-root `.env`):
//!   cargo run --manifest-path src-tauri/Cargo.toml --bin bars_probe [SYMBOL...]
//!
//! Read-only: REST reads + one raw history-KL walk per symbol; no trading calls.

use std::collections::BTreeMap;
use std::io;
use std::net::SocketAddr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri_app_lib::alpaca::client::AlpacaClient;
use tauri_app_lib::protocol as proto;
use tauri_app_lib::webull::client::WebullClient;
use chrono::{Datelike, Timelike};
use proto::{Security, kl_type, market, proto_id};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const GATEWAY: &str = "127.0.0.1:11111";

/// One bar as returned by OpenD: `(ts_ms, provider label, open, high, low, close, volume)`.
type Row = (i64, String, f64, f64, f64, f64, i64);
const DEFAULT_SYMBOLS: &[&str] = &["SPY", "AAPL", "NVDA", "TSLA"];
const FAST_DAYS: i64 = 3;
const DEEP_DAYS: i64 = 21;
const TOTAL_LIMIT: usize = 10_000;

/// US Eastern UTC offset in seconds (DST-aware), mirroring the app's window floor.
fn probe_eastern_offset_seconds(ts: chrono::DateTime<chrono::Utc>) -> i64 {
    use chrono::{Datelike, TimeZone};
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
    // 02:00 Eastern local == 07:00 UTC (start) and 06:00 UTC (end).
    let dst_start = chrono::Utc
        .with_ymd_and_hms(year, 3, nth_weekday(march, 2, chrono::Weekday::Sun), 7, 0, 0)
        .single()
        .expect("march dst start");
    let dst_end = chrono::Utc
        .with_ymd_and_hms(year, 11, nth_weekday(november, 1, chrono::Weekday::Sun), 6, 0, 0)
        .single()
        .expect("november dst end");
    if ts >= dst_start && ts < dst_end {
        4 * 3600
    } else {
        5 * 3600
    }
}

/// Format a UTC instant as the US/Eastern WALL-CLOCK string OpenD expects for its
/// `RequestHistoryKL` cursors. Formatting a UTC instant directly emits the UTC clock, which
/// OpenD then reads as Eastern -- shifting every cursor by the offset (4h under EDT).
fn probe_et_string(ts: chrono::DateTime<chrono::Utc>) -> String {
    let offset = probe_eastern_offset_seconds(ts);
    (ts - chrono::Duration::seconds(offset))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string()
}

/// Floor a UTC instant to the 04:00 ET pre-market open of its Eastern calendar date.
fn probe_floor_to_eastern_session_open(ts: chrono::DateTime<chrono::Utc>) -> chrono::DateTime<chrono::Utc> {
    let offset = probe_eastern_offset_seconds(ts);
    let eastern = ts - chrono::Duration::seconds(offset);
    eastern
        .date_naive()
        .and_hms_opt(4, 0, 0)
        .expect("04:00")
        .and_utc()
        + chrono::Duration::seconds(offset)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn utc_y_m_d_h_m(ms: i64) -> (i32, u32, u32, u32, u32) {
    let dt = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms);
    match dt {
        Some(d) => {
            let n = d.date_naive();
            (n.year(), n.month(), n.day(), d.hour(), d.minute())
        }
        None => (0, 0, 0, 0, 0),
    }
}

/// US Eastern offset (seconds) for a UTC unix second: EST=-5h, EDT=-4h (2nd Sun Mar → 1st Sun Nov).
fn et_offset_secs(utc_secs: i64) -> i64 {
    let dt = match chrono::DateTime::<chrono::Utc>::from_timestamp(utc_secs, 0) {
        Some(d) => d,
        None => return -5 * 3600,
    };
    let year = dt.date_naive().year();
    let dst_start = second_sunday_march_utc(year);
    let dst_end = first_sunday_november_utc(year);
    if utc_secs >= dst_start && utc_secs < dst_end {
        -4 * 3600
    } else {
        -5 * 3600
    }
}

fn second_sunday_march_utc(year: i32) -> i64 {
    let mar1 = chrono::NaiveDate::from_ymd_opt(year, 3, 1).unwrap();
    let first = (0..7)
        .find(|d| mar1.checked_add_days(chrono::Days::new(*d as u64)).unwrap().weekday() == chrono::Weekday::Sun)
        .unwrap() as u32;
    let day = 1 + first + 7;
    chrono::NaiveDate::from_ymd_opt(year, 3, day)
        .unwrap()
        .and_hms_opt(7, 0, 0)
        .unwrap()
        .and_utc()
        .timestamp()
}

fn first_sunday_november_utc(year: i32) -> i64 {
    let nov1 = chrono::NaiveDate::from_ymd_opt(year, 11, 1).unwrap();
    let first = (0..7)
        .find(|d| nov1.checked_add_days(chrono::Days::new(*d as u64)).unwrap().weekday() == chrono::Weekday::Sun)
        .unwrap() as u32;
    let day = 1 + first;
    chrono::NaiveDate::from_ymd_opt(year, 11, day)
        .unwrap()
        .and_hms_opt(6, 0, 0)
        .unwrap()
        .and_utc()
        .timestamp()
}

/// ET wall clock as (year, month, day, hour, minute).
fn et_wall(ms: i64) -> (i32, u32, u32, u32, u32) {
    let secs = ms / 1000;
    utc_y_m_d_h_m((secs + et_offset_secs(secs)) * 1000)
}

fn fmt_et(ms: i64) -> String {
    let (y, mo, d, h, mi) = et_wall(ms);
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02} ET")
}

fn fmt_utc(ms: i64) -> String {
    let (y, mo, d, h, mi) = utc_y_m_d_h_m(ms);
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02} UTC")
}

#[derive(Default, Clone)]
struct SessionCounts {
    pm: u32,
    rth: u32,
    ah: u32,
    overnight: u32,
}

struct Buckets {
    by_day: BTreeMap<String, SessionCounts>,
    day_extents: BTreeMap<String, (i64, i64)>,
    hour_presence: BTreeMap<String, u32>,
    pm_total: u32,
    rth_total: u32,
    ah_total: u32,
    overnight_total: u32,
    first_ms: Option<i64>,
    last_ms: Option<i64>,
    earliest_pm_ms: Option<i64>,
    last_trading_day: Option<String>,
}

impl Buckets {
    fn new() -> Self {
        Buckets {
            by_day: BTreeMap::new(),
            day_extents: BTreeMap::new(),
            hour_presence: BTreeMap::new(),
            pm_total: 0,
            rth_total: 0,
            ah_total: 0,
            overnight_total: 0,
            first_ms: None,
            last_ms: None,
            earliest_pm_ms: None,
            last_trading_day: None,
        }
    }

    fn push(&mut self, ts_ms: i64, is_trading_day: bool) {
        if self.first_ms.is_none() || ts_ms < self.first_ms.unwrap() {
            self.first_ms = Some(ts_ms);
        }
        if self.last_ms.is_none() || ts_ms > self.last_ms.unwrap() {
            self.last_ms = Some(ts_ms);
        }
        let (year, mo, d, h, mi) = et_wall(ts_ms);
        let key = format!("{year}-{mo:02}-{d:02}");
        let minute = (h as i32) * 60 + (mi as i32);
        let extent = self.day_extents.entry(key.clone()).or_insert((ts_ms, ts_ms));
        extent.0 = extent.0.min(ts_ms);
        extent.1 = extent.1.max(ts_ms);
        let bucket = self.by_day.entry(key.clone()).or_default();
        if is_trading_day && minute >= 240 && minute < 1200 {
            let hk = format!("{key}#{h:02}");
            *self.hour_presence.entry(hk).or_insert(0) += 1;
            self.last_trading_day = Some(key.clone());
        }
        if minute >= 240 && minute < 570 {
            bucket.pm += 1;
            self.pm_total += 1;
            if self.earliest_pm_ms.is_none() || ts_ms < self.earliest_pm_ms.unwrap() {
                self.earliest_pm_ms = Some(ts_ms);
            }
        } else if minute >= 570 && minute < 960 {
            bucket.rth += 1;
            self.rth_total += 1;
        } else if minute >= 960 && minute < 1200 {
            bucket.ah += 1;
            self.ah_total += 1;
        } else {
            bucket.overnight += 1;
            self.overnight_total += 1;
        }
    }

    fn report(&self, provider: &str, symbol: &str, window: &str, extra: &str) {
        println!("== [{provider}] {symbol} window={window} {extra}");
        println!(
            "   payload={} pm={} rth={} ah={} overnight={} first={} last={} earliest_pm={}",
            self.pm_total + self.rth_total + self.ah_total + self.overnight_total,
            self.pm_total,
            self.rth_total,
            self.ah_total,
            self.overnight_total,
            self.first_ms.map(fmt_et).unwrap_or_else(|| "none".into()),
            self.last_ms.map(fmt_et).unwrap_or_else(|| "none".into()),
            self.earliest_pm_ms.map(fmt_et).unwrap_or_else(|| "none".into())
        );
        for (key, c) in &self.by_day {
            let (first, last) = self.day_extents.get(key).copied().unwrap_or_default();
            println!("   day {key}: pm={} rth={} ah={} first={} last={}{}", c.pm, c.rth, c.ah, fmt_et(first), fmt_et(last), if c.overnight > 0 { format!(" overnight={}", c.overnight) } else { String::new() });
        }
        let last_day = self.last_trading_day.as_deref().unwrap_or("----");
        let hours = (4..20).map(|hour| format!("{hour:02}h={}", self.hour_presence.get(&format!("{last_day}#{hour:02}")).copied().unwrap_or(0))).collect::<Vec<_>>().join(" ");
        println!("   last trading day {last_day} hour-presence: {hours}");
    }
}

fn ts_to_bucket(ts_ms: i64) -> bool {
    // weekdays only (1=Mon..5=Fri)
    let secs = ts_ms / 1000;
    let local = secs + et_offset_secs(secs);
    let dow = chrono::DateTime::<chrono::Utc>::from_timestamp(local, 0)
        .map(|d| d.weekday().num_days_from_monday())
        .unwrap_or(9);
    dow >= 1 && dow <= 5
}

struct Probe {
    stream: TcpStream,
    buf: Vec<u8>,
    serial: u32,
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

    async fn request(&mut self, id: u32, body: Vec<u8>) -> Result<proto::RspEnvelope, String> {
        let s = self.send(id, body).await.map_err(|e| e.to_string())?;
        loop {
            let frame = self
                .read_frame()
                .await
                .map_err(|e| e.to_string())?
                .ok_or("connection closed while awaiting response")?;
            if frame.serial_no == s {
                return proto::parse_response_envelope(&frame.body).map_err(|e| format!("bad response envelope: {e}"));
            }
        }
    }

    async fn init(&mut self) -> Result<(), String> {
        let env = self
            .request(
                proto_id::INIT_CONNECT,
                proto::encode_init_connect(proto::CLIENT_ID, proto::CLIENT_VERSION, true, proto::PROTO_FMT_PROTOBUF as i64),
            )
            .await?;
        if env.ret_type != 0 {
            return Err(format!("INIT_CONNECT rejected ret={} msg={:?}", env.ret_type, env.ret_msg));
        }
        Ok(())
    }

    /// Raw OpenD RequestHistoryKL 1m walk — same paging/limit as the production
    /// `history_kl_1m` (page 800, cursor = newest+60s, keep LATEST total_limit).
    ///
    /// Returns the bars plus the symbol OpenD echoed back. The RESPONSE carries its own
    /// `security`, so request/response correlation can be checked at the boundary rather than
    /// assumed. OHLC is carried through (not just counts) so a series can be fingerprinted and
    /// two symbols genuinely proven different.
    async fn history_kl_1m(
        &mut self,
        sec: &Security,
        begin: &str,
        end: &str,
        total_limit: usize
    ) -> Result<(Vec<Row>, Option<(i64, String)>), String> {
        let page_limit: i64 = 800;
        let total_limit = total_limit.clamp(1, 10_000);
        let mut cursor = begin.to_string();
        let mut all: Vec<Row> = Vec::new();
        let mut pages = 0;
        let mut echoed: Option<(i64, String)> = None;
        loop {
            pages += 1;
            let body = proto::encode_request_history_kl(sec, kl_type::_1_MIN, &cursor, end, page_limit, true, 0);
            let env = self.request(proto_id::QOT_REQUEST_HISTORY_KL, body).await?;
            if env.ret_type != 0 {
                return Err(format!("QOT_REQUEST_HISTORY_KL ret={} msg={:?}", env.ret_type, env.ret_msg));
            }
            let s2c = env.s2c.as_deref().ok_or("empty s2c")?;
            let parsed = proto::parse_kl_s2c(s2c).map_err(|e| e.to_string())?;
            if echoed.is_none() && !parsed.security.code.is_empty() {
                echoed = Some((parsed.security.market, parsed.security.code.clone()));
            }
            let mut got: Vec<Row> = parsed
                .kls
                .into_iter()
                .filter(|kl| !kl.is_blank && kl.timestamp > 0.0)
                .map(|kl| {
                    (
                        kl.timestamp as i64 * 1000,
                        kl.time.clone(),
                        kl.open_price,
                        kl.high_price,
                        kl.low_price,
                        kl.close_price,
                        kl.volume,
                    )
                })
                .collect();
            let got_n = got.len();
            all.append(&mut got);
            all.sort_by_key(|b| b.0);
            all.dedup_by_key(|b| b.0);
            let newest = all.iter().map(|b| b.0).max().unwrap_or(0);
            if newest == 0 || got_n == 0 {
                break;
            }
            cursor = probe_et_string(
                chrono::DateTime::<chrono::Utc>::from_timestamp_millis(newest + 60_000)
                    .unwrap_or_else(chrono::Utc::now),
            );
            if all.len() >= total_limit || pages >= 18 {
                break;
            }
        }
        if all.len() > total_limit {
            all = all[all.len() - total_limit..].to_vec();
        }
        Ok((all, echoed))
    }
}

/// Order-independent-but-deterministic fingerprint of a bar series. FNV-1a over the OHLCV of
/// a fixed stride, so two symbols with the same bar COUNT but different prices still differ.
fn series_fingerprint(rows: &[Row]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let step = (rows.len() / 200).max(1);
    for (i, r) in rows.iter().enumerate() {
        if i % step != 0 {
            continue;
        }
        for byte in format!("{}|{:.4}|{:.4}|{:.4}|{:.4}|{}", r.0, r.2, r.3, r.4, r.5, r.6).bytes() {
            hash ^= byte as u64;
            hash = hash.wrapping_mul(0x1000_0000_01b3);
        }
    }
    format!("{hash:016x}")
}

async fn walk_window(p: &mut Probe, sec: &Security, begin: &str, end: &str, label: &str) {
    match p.history_kl_1m(sec, begin, end, TOTAL_LIMIT).await {
        Err(e) => {
            println!("== [moomoo] {} window={label} ERROR {e}", sec.code);
        }
        Ok((rows, echoed)) => {
            if rows.is_empty() {
                println!("== [moomoo] {} window={label} ZERO BARS", sec.code);
                return;
            }
            // REQUEST/RESPONSE CORRELATION at the boundary: OpenD echoes the security it
            // answered for. Equal bar COUNTS across symbols proved nothing; identity does.
            let echo = match &echoed {
                Some((market, code)) if *code == sec.code => format!("US.{code}"),
                Some((market, code)) => format!("MISMATCH: asked US.{} got M{market}.{code}", sec.code),
                None => "NONE".to_string(),
            };
            println!(
                "== [moomoo] {} window={label} echo={echo} rows={} fingerprint={} raw_first_kl=\"{}\" raw_last_kl=\"{}\" raw_first_converted={} raw_last_converted={}",
                sec.code,
                rows.len(),
                series_fingerprint(&rows),
                rows.first().map(|r| r.1.as_str()).unwrap_or(""),
                rows.last().map(|r| r.1.as_str()).unwrap_or(""),
                rows.first().map(|r| fmt_et(r.0)).unwrap_or_default(),
                rows.last().map(|r| fmt_et(r.0)).unwrap_or_default()
            );
            // Sampled OHLC so a human can see the series is really that instrument's.
            let sample_at = [0, rows.len() / 4, rows.len() / 2, (rows.len() * 3) / 4, rows.len() - 1];
            for i in sample_at {
                if let Some(r) = rows.get(i) {
                    println!(
                        "   ohlc[{i}] ts={} o={:.4} h={:.4} l={:.4} c={:.4} v={}",
                        fmt_et(r.0), r.2, r.3, r.4, r.5, r.6
                    );
                }
            }
            let mut b = Buckets::new();
            for r in &rows {
                b.push(r.0, ts_to_bucket(r.0));
            }
            b.report("moomoo", &sec.code, label, &format!("rows={}", rows.len()));
        }
    }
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
        DEFAULT_SYMBOLS.iter().map(|s| s.to_string()).collect()
    } else {
        symbols
    };

    let now = now_ms();
    let end_utc = probe_et_string(
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now).unwrap_or_else(chrono::Utc::now),
    );
    // Floor both window starts to the 04:00 ET session open, matching the app's fix.
    // A bare `now - N days` lands at the current time of day and amputates the pre-market
    // open of the oldest included session, so the probe must measure the FIXED behaviour.
    let fast_start = probe_floor_to_eastern_session_open(
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now - FAST_DAYS * 86_400_000)
            .unwrap_or_else(chrono::Utc::now),
    );
    let deep_start = probe_floor_to_eastern_session_open(
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now - DEEP_DAYS * 86_400_000)
            .unwrap_or_else(chrono::Utc::now),
    );
    let fast_begin = probe_et_string(fast_start);
    let deep_begin = probe_et_string(deep_start);
    let fast_iso = fast_start.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let deep_iso = deep_start.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let end_iso = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    println!("[bars_probe] now_utc={} fast_window=[{fast_begin} -> {end_utc}] deep_window=[{deep_begin} -> {end_utc}]", fmt_utc(now));

    // ---------------- MOOMOO (raw MTAP against the live OpenD gateway) ----------------
    let addr: SocketAddr = match GATEWAY.parse() {
        Ok(a) => a,
        Err(e) => {
            println!("bad gateway address {GATEWAY}: {e}");
            return;
        }
    };
    if std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_err() {
        println!("[SKIP] OpenD gateway not reachable at {GATEWAY}. Start OpenD first; no code failure.");
    } else {
        let stream = match TcpStream::connect(addr).await {
            Ok(s) => s,
            Err(e) => {
                println!("[FAIL] TCP connect: {e}");
                return;
            }
        };
        let mut p = Probe { stream, buf: Vec::new(), serial: 1 };
        if let Err(e) = p.init().await {
            println!("[FAIL] handshake: {e}");
            return;
        }
        for sym in &symbols {
            let sec = Security { market: market::US, code: sym.clone() };
            walk_window(&mut p, &sec, &fast_begin, &end_utc, "fast3d").await;
            walk_window(&mut p, &sec, &deep_begin, &end_utc, "deep21d").await;
        }
    }

    // ---------------- ALPACA (production REST path) ----------------
    match AlpacaClient::from_env() {
        Ok(client) => {
            let mut ok = false;
            for sym in &symbols {
                match client.get_bars(sym, "1Min", &fast_iso, &end_iso, TOTAL_LIMIT as u32).await {
                    Ok(bars) => {
                        ok = true;
                        let mut b = Buckets::new();
                        for bar in &bars {
                            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&bar.timestamp) {
                                b.push(dt.timestamp_millis(), ts_to_bucket(dt.timestamp_millis()));
                            }
                        }
                        b.report("alpaca", sym, "fast3d", &format!("rest_1min={} feed={}", bars.len(), client.feed));
                    }
                    Err(err) => println!("== [alpaca] {sym} window=fast3d ERROR {}", err.message()),
                }
                match client.get_bars(sym, "1Min", &deep_iso, &end_iso, TOTAL_LIMIT as u32).await {
                    Ok(bars) => {
                        let mut b = Buckets::new();
                        for bar in &bars {
                            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&bar.timestamp) {
                                b.push(dt.timestamp_millis(), ts_to_bucket(dt.timestamp_millis()));
                            }
                        }
                        b.report("alpaca", sym, "deep21d", &format!("rest_1min={}", bars.len()));
                    }
                    Err(err) => println!("== [alpaca] {sym} window=deep21d ERROR {}", err.message()),
                }
            }
            if !ok {
                println!("== [alpaca] no symbol delivered REST bars");
            }
        }
        Err(err) => println!("[SKIP] AlpacaClient::from_env: {}", err.message()),
    }

    // ---------------- WEBULL (production count-based path) ----------------
    match WebullClient::from_env() {
        Ok(client) => {
            for sym in &symbols {
                match client.get_bars_with_count(sym, WebullClient::WEBULL_BARS_MAX_COUNT).await {
                    Ok(bars) => {
                        let mut b = Buckets::new();
                        for bar in &bars {
                            if let Some(ms) = tauri_app_lib::webull::models::parse_webull_time_ms(&bar.time) {
                                b.push(ms, ts_to_bucket(ms));
                            }
                        }
                        b.report("webull", sym, "latest1200", &format!("raw={} first_raw=\"{}\" last_raw=\"{}\"", bars.len(), bars.first().map(|x| x.time.as_str()).unwrap_or(""), bars.last().map(|x| x.time.as_str()).unwrap_or("")));
                    }
                    Err(err) => println!("== [webull] {sym} window=latest1200 ERROR {}", err.message()),
                }
                let complete_end = fast_start + chrono::Duration::hours(16);
                match client
                    .get_bars_with_window(
                        sym,
                        WebullClient::WEBULL_BARS_MAX_COUNT,
                        Some(fast_start.timestamp_millis()),
                        Some(complete_end.timestamp_millis()),
                        &tauri_app_lib::webull::client::BarsRequestContext::fast(),
                    )
                    .await
                {
                    Ok(bars) => {
                        let mut b = Buckets::new();
                        for bar in &bars {
                            if let Some(ms) = tauri_app_lib::webull::models::parse_webull_time_ms(&bar.time) {
                                b.push(ms, ts_to_bucket(ms));
                            }
                        }
                        b.report("webull", sym, "bounded-complete-day", &format!("raw={}", bars.len()));
                    }
                    Err(err) => println!("== [webull] {sym} window=bounded-complete-day ERROR {}", err.message()),
                }
                match client
                    .get_bars_paged(
                        sym,
                        WebullClient::WEBULL_HISTORY_MAX_COUNT,
                        Some(deep_start.timestamp_millis()),
                        Some(now),
                        &tauri_app_lib::webull::client::BarsRequestContext::deep(None),
                    )
                    .await
                {
                    Ok(bars) => {
                        let mut b = Buckets::new();
                        for bar in &bars {
                            if let Some(ms) = tauri_app_lib::webull::models::parse_webull_time_ms(&bar.time) {
                                b.push(ms, ts_to_bucket(ms));
                            }
                        }
                        b.report("webull", sym, "deep-paged", &format!("raw={}", bars.len()));
                    }
                    Err(err) => println!("== [webull] {sym} window=deep-paged ERROR {}", err.message()),
                }
            }
        }
        Err(err) => println!("[SKIP] WebullClient::from_env: {}", err.message()),
    }

    println!("[bars_probe] done");
}
