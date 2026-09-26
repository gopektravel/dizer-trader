use crate::moomoo::models::*;
use crate::moomoo::protocol::*;
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::time::MissedTickBehavior;

pub const GATEWAY_HOST: &str = "127.0.0.1";
pub const GATEWAY_PORT: u16 = 11111;

static SERIAL: AtomicU64 = AtomicU64::new(1);

fn next_serial() -> u32 {
    let v = SERIAL.fetch_add(1, Ordering::Relaxed);
    ((v % (u32::MAX as u64)) as u32).max(1)
}

#[derive(Debug)]
pub enum OutMsg {
    Frame(Vec<u8>),
    Stop,
}

#[derive(Debug, Clone)]
pub enum SessionError {
    Wire(String),
    Remote(String),
    Timeout,
    Closed,
    Reconnecting,
}

impl fmt::Display for SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SessionError::Wire(s) => write!(f, "Moomoo protocol error: {s}"),
            SessionError::Remote(s) => write!(f, "{s}"),
            SessionError::Timeout => write!(f, "Moomoo gateway request timed out"),
            SessionError::Closed => write!(f, "Moomoo gateway closed the connection"),
            SessionError::Reconnecting => write!(f, "Moomoo gateway is not connected"),
        }
    }
}

impl std::error::Error for SessionError {}

#[derive(Debug, Clone)]
pub struct RawResponse {
    pub ret_type: i64,
    pub ret_msg: String,
    pub err_code: i64,
    pub s2c: Option<Vec<u8>>,
}

impl RawResponse {
    pub fn ok_s2c(&self) -> Result<&[u8], SessionError> {
        if self.ret_type != 0 {
            return Err(SessionError::Remote(join_error(self)));
        }
        self.s2c
            .as_deref()
            .ok_or_else(|| SessionError::Wire("response missing payload".to_string()))
    }
}

fn join_error(env: &RawResponse) -> String {
    if !env.ret_msg.is_empty() {
        env.ret_msg.clone()
    } else if env.err_code != 0 {
        format!("Moomoo error code {}", env.err_code)
    } else {
        format!("Moomoo error code {}", env.ret_type)
    }
}

fn env_error(env: &crate::moomoo::protocol::RspEnvelope) -> String {
    if !env.ret_msg.is_empty() {
        env.ret_msg.clone()
    } else if env.err_code != 0 {
        format!("Moomoo error code {}", env.err_code)
    } else {
        format!("Moomoo error code {}", env.ret_type)
    }
}

impl From<crate::moomoo::protocol::RspEnvelope> for RawResponse {
    fn from(env: crate::moomoo::protocol::RspEnvelope) -> Self {
        RawResponse { ret_type: env.ret_type, ret_msg: env.ret_msg, err_code: env.err_code, s2c: env.s2c }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SubKind {
    basic: bool,
    depth: bool,
    bars: bool,
}

#[derive(Debug, Clone, Default)]
struct QuoteCell {
    bid: f64,
    ask: f64,
    bid_size: i64,
    ask_size: i64,
    last: f64,
    last_size: i64,
    ts: i64,
}

#[derive(Debug)]
enum Pending {
    User(oneshot::Sender<Result<RawResponse, SessionError>>),
    Internal,
}

/// One resting order-book level (price + current shares + resting order count).
#[derive(Debug, Clone)]
struct OrderBookRow {
    price: f64,
    volume: i64,
    order_count: i32,
}

/// Per-symbol maintained Level 2 book. OpenD ORDER_BOOK pushes are INCREMENTAL
/// (only the changed levels); keys are prices scaled to tenths of a cent so float
/// wobble can never split one price into two rows. A level with volume 0 is DELETED
/// — that is how resting orders genuinely drain from the ladder.
#[derive(Debug, Default)]
struct OrderBookSession {
    /// price-key (ascending) → row. Best ask = first (lowest price).
    asks: BTreeMap<i64, OrderBookRow>,
    /// price-key (ascending) → row. Best bid = last (highest price).
    bids: BTreeMap<i64, OrderBookRow>,
    updated_at: i64,
}

/// Coherent book key for a price — sub-cent granularity with float-wobble tolerance.
fn book_key(price: f64) -> i64 {
    (price * 1000.0).round() as i64
}

/**
 * Merge one INCREMENTAL ORDER_BOOK push into the maintained session. Levels with
 * volume > 0 are inserted/updated; a pushed level with volume 0 is DELETED (the
 * resting orders drained). Unmentioned levels are left untouched.
 */
fn merge_order_book_update(book: &mut OrderBookSession, asks: &[OrderBook], bids: &[OrderBook]) {
    for a in asks {
        let key = book_key(a.price);
        if a.price > 0.0 && a.volume > 0 {
            book.asks.insert(key, OrderBookRow { price: a.price, volume: a.volume, order_count: a.order_count });
        } else if a.price > 0.0 {
            book.asks.remove(&key);
        }
    }
    for b in bids {
        let key = book_key(b.price);
        if b.price > 0.0 && b.volume > 0 {
            book.bids.insert(key, OrderBookRow { price: b.price, volume: b.volume, order_count: b.order_count });
        } else if b.price > 0.0 {
            book.bids.remove(&key);
        }
    }
}

/** Max levels emitted per side (the ladder renders the top dozen; this bounds payloads). */
const SLICE_BOOK_MAX: usize = 30;

#[derive(Debug)]
struct Shared {
    state: &'static str,
    error: Option<String>,
    warning: Option<String>,
    connected_at: Option<i64>,
    session_phase: Option<String>,
    market_us: i64,
    quote_right: String,
    order_book_capable: bool,
    has_realtime: bool,
    subscribed: BTreeMap<String, SubKind>,
    quote_cells: HashMap<String, QuoteCell>,
    orderbooks: HashMap<String, OrderBookSession>,
    last_activity: Option<i64>,
    pending: HashMap<u32, Pending>,
    server_ver: Option<i64>,
}

impl Default for Shared {
    fn default() -> Self {
        Shared {
            state: "DISCONNECTED",
            error: None,
            warning: None,
            connected_at: None,
            session_phase: None,
            market_us: 0,
            quote_right: "NONE".to_string(),
            order_book_capable: false,
            has_realtime: false,
            subscribed: BTreeMap::new(),
            quote_cells: HashMap::new(),
            orderbooks: HashMap::new(),
            last_activity: None,
            pending: HashMap::new(),
            server_ver: None,
        }
    }
}

#[derive(Debug, Default)]
struct WorkerSlot {
    running: bool,
    tx: Option<mpsc::UnboundedSender<OutMsg>>,
}

#[derive(Clone)]
pub struct Client {
    app: AppHandle,
    worker: Arc<Mutex<WorkerSlot>>,
    shared: Arc<Mutex<Shared>>,
}

impl Client {
    pub fn new(app: AppHandle) -> Self {
        Client { app, worker: Arc::new(Mutex::new(WorkerSlot::default())), shared: Arc::new(Mutex::new(Shared::default())) }
    }

    pub async fn connect(&self) -> Result<MoomooStreamSnapshot, String> {
        {
            let mut slot = self.worker.lock().await;
            if !slot.running {
                let (tx, rx) = mpsc::unbounded_channel();
                slot.tx = Some(tx);
                slot.running = true;
                let client = self.clone();
                tokio::spawn(async move {
                    client.worker_loop(rx).await;
                });
            }
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let snap = self.snapshot().await;
            match snap.state.as_str() {
                "CONNECTED" | "RECONNECTING" => return Ok(snap),
                "ERROR" => {
                    let msg = snap.error_message.unwrap_or_else(|| "Moomoo gateway error".to_string());
                    return Err(msg);
                }
                _ => {}
            }
            if Instant::now() >= deadline {
                return Err(format!("Moomoo OpenD gateway not reachable at {GATEWAY_HOST}:{GATEWAY_PORT} within 15s"));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub async fn disconnect(&self) -> Result<MoomooStreamSnapshot, String> {
        let tx = {
            let mut slot = self.worker.lock().await;
            slot.running = false;
            slot.tx.take()
        };
        if let Some(tx) = tx {
            let _ = tx.send(OutMsg::Stop);
        }
        {
            let mut sh = self.shared.lock().await;
            sh.state = "DISCONNECTED";
            sh.error = None;
            sh.connected_at = None;
            sh.last_activity = Some(now_ms());
            sh.subscribed.clear();
            sh.quote_cells.clear();
            let drained: Vec<Pending> = sh.pending.drain().map(|(_, p)| p).collect();
            for p in drained {
                if let Pending::User(tx) = p {
                    let _ = tx.send(Err(SessionError::Closed));
                }
            }
        }
        self.emit_state().await;
        Ok(self.snapshot().await)
    }

    pub async fn subscribe(&self, symbol: &str) -> Result<MoomooStreamSnapshot, String> {
        self.modify_subscription(symbol, false, true).await
    }

    pub async fn unsubscribe(&self, symbol: &str) -> Result<MoomooStreamSnapshot, String> {
        let snap = self.modify_subscription(symbol, false, false).await?;
        if let Ok((_market, code)) = normalize_security(symbol) {
            let mut sh = self.shared.lock().await;
            sh.orderbooks.remove(&code);
        }
        Ok(snap)
    }

    pub async fn subscribe_bars(&self, symbol: &str) -> Result<MoomooStreamSnapshot, String> {
        self.modify_bars(symbol, true).await
    }

    pub async fn unsubscribe_bars(&self, symbol: &str) -> Result<MoomooStreamSnapshot, String> {
        self.modify_bars(symbol, false).await
    }

    pub async fn subscribe_depth(&self, symbol: &str) -> Result<MoomooStreamSnapshot, String> {
        // A fresh depth subscription must never inherit a stale cached book: clear the
        // maintained session BEFORE subscribing so only new ORDER_BOOK pushes repopulate.
        if let Ok((_market, code)) = normalize_security(symbol) {
            let mut sh = self.shared.lock().await;
            sh.orderbooks.remove(&code);
        }
        self.modify_subscription(symbol, true, true).await
    }

    pub async fn unsubscribe_depth(&self, symbol: &str) -> Result<MoomooStreamSnapshot, String> {
        let snap = self.modify_subscription(symbol, true, false).await?;
        if let Ok((_market, code)) = normalize_security(symbol) {
            let mut sh = self.shared.lock().await;
            sh.orderbooks.remove(&code);
        }
        Ok(snap)
    }

    async fn modify_subscription(&self, symbol: &str, depth: bool, want: bool) -> Result<MoomooStreamSnapshot, String> {
        let (market, code) = normalize_security(symbol).map_err(|e| e.to_string())?;
        let old = self.current_sub_kind(&code).await;
        let new = if depth {
            SubKind { basic: if want { true } else { old.basic }, depth: want, bars: old.bars }
        } else {
            SubKind { basic: want, depth: old.depth, bars: old.bars }
        };
        self.apply_sub_kind(&code, market, old, new).await
    }

    async fn modify_bars(&self, symbol: &str, want: bool) -> Result<MoomooStreamSnapshot, String> {
        let (market, code) = normalize_security(symbol).map_err(|e| e.to_string())?;
        let old = self.current_sub_kind(&code).await;
        let new = SubKind { basic: old.basic || want, depth: old.depth, bars: want };
        self.apply_sub_kind(&code, market, old, new).await
    }

    async fn apply_sub_kind(&self, code: &str, market: i64, old: SubKind, new: SubKind) -> Result<MoomooStreamSnapshot, String> {
        if new == old {
            return Ok(self.snapshot().await);
        }
        {
            let mut sh = self.shared.lock().await;
            sh.subscribed.insert(code.to_string(), new);
        }
        let old_types = sub_types_of(old);
        let new_types = sub_types_of(new);
        let to_add: Vec<i64> = new_types.iter().copied().filter(|t| !old_types.contains(t)).collect();
        let to_remove: Vec<i64> = old_types.iter().copied().filter(|t| !new_types.contains(t)).collect();
        if !to_add.is_empty() {
            if let Err(e) = self.request_sub(&[(market, code.to_string())], &to_add, true).await {
                {
                    let mut sh = self.shared.lock().await;
                    sh.subscribed.insert(code.to_string(), old);
                }
                return Err(e);
            }
            if new.basic {
                self.warm_basic(code).await;
            }
        }
        if !to_remove.is_empty() {
            let _ = self.request_sub(&[(market, code.to_string())], &to_remove, false).await;
        }
        self.emit_state().await;
        Ok(self.snapshot().await)
    }

    async fn current_sub_kind(&self, code: &str) -> SubKind {
        let sh = self.shared.lock().await;
        sh.subscribed.get(code).copied().unwrap_or(SubKind { basic: false, depth: false, bars: false })
    }

    async fn request_sub(&self, securities: &[(i64, String)], sub_types: &[i64], is_sub: bool) -> Result<RawResponse, String> {
        let secs: Vec<Security> = securities.iter().map(|(m, c)| Security { market: *m, code: c.clone() }).collect();
        let body = encode_qot_sub(&secs, sub_types, is_sub, true, true);
        self.rpc(proto_id::QOT_SUB, body).await.map_err(|e| e.to_string())
    }

    async fn warm_basic(&self, code: &str) {
        let secs = vec![Security { market: market::US, code: code.to_string() }];
        let body = encode_get_security_snapshot(&secs);
        let serial = next_serial();
        {
            let mut sh = self.shared.lock().await;
            sh.pending.insert(serial, Pending::Internal);
        }
        let frame = build_frame(proto_id::QOT_GET_SECURITY_SNAPSHOT, serial, &body);
        let _ = self.send(OutMsg::Frame(frame)).await;
    }

    async fn rpc(&self, proto: u32, body: Vec<u8>) -> Result<RawResponse, SessionError> {
        let serial = next_serial();
        let (tx, rx) = oneshot::channel();
        {
            let mut sh = self.shared.lock().await;
            sh.pending.insert(serial, Pending::User(tx));
        }
        let frame = build_frame(proto, serial, &body);
        self.send(OutMsg::Frame(frame)).await?;
        match tokio::time::timeout(Duration::from_secs(10), rx).await {
            Err(_) => {
                {
                    let mut sh = self.shared.lock().await;
                    sh.pending.remove(&serial);
                }
                Err(SessionError::Timeout)
            }
            Ok(Err(_)) => Err(SessionError::Closed),
            Ok(Ok(Ok(env))) => Ok(env),
            Ok(Ok(Err(e))) => Err(e),
        }
    }

    async fn send(&self, msg: OutMsg) -> Result<(), SessionError> {
        let slot = self.worker.lock().await;
        match &slot.tx {
            Some(tx) => tx.send(msg).map_err(|_| SessionError::Closed),
            None => Err(SessionError::Reconnecting),
        }
    }

    async fn worker_loop(&self, mut rx: mpsc::UnboundedReceiver<OutMsg>) {
        let mut backoff = Duration::from_secs(1);
        loop {
            let outcome = self.run_session(&mut rx).await;
            match outcome {
                RunOutcome::Stopped => break,
                RunOutcome::Reconnect => {
                    backoff = Duration::from_secs(1);
                }
                RunOutcome::Failed(msg) => {
                    {
                        let mut sh = self.shared.lock().await;
                        sh.state = "ERROR";
                        sh.error = Some(msg.clone());
                        sh.warning = Some(msg);
                        sh.connected_at = None;
                        sh.last_activity = Some(now_ms());
                    }
                    self.emit_state().await;
                }
            }
            tokio::time::sleep(backoff).await;
            backoff = backoff.saturating_mul(2).min(Duration::from_secs(30));
        }
        {
            let mut sh = self.shared.lock().await;
            sh.state = "DISCONNECTED";
            sh.error = None;
            sh.connected_at = None;
            sh.subscribed.clear();
            sh.quote_cells.clear();
            let drained: Vec<Pending> = sh.pending.drain().map(|(_, p)| p).collect();
            for p in drained {
                if let Pending::User(tx) = p {
                    let _ = tx.send(Err(SessionError::Closed));
                }
            }
        }
    }

    async fn run_session(&self, rx: &mut mpsc::UnboundedReceiver<OutMsg>) -> RunOutcome {
        {
            let mut sh = self.shared.lock().await;
            sh.state = "CONNECTING";
            sh.error = None;
            sh.connected_at = None;
            sh.last_activity = Some(now_ms());
            sh.quote_right = "NONE".to_string();
            sh.order_book_capable = false;
            sh.has_realtime = false;
        }
        self.emit_state().await;
        let conn = match open_connection(self).await {
            Ok(c) => c,
            Err(msg) => return RunOutcome::Failed(msg),
        };
        {
            let mut sh = self.shared.lock().await;
            sh.state = "CONNECTED";
            sh.connected_at = Some(now_ms());
            sh.last_activity = Some(now_ms());
        }
        let subs: Vec<(String, SubKind)> = {
            let sh = self.shared.lock().await;
            sh.subscribed.iter().map(|(c, k)| (c.clone(), *k)).collect()
        };
        for (code, kind) in subs {
            let types = sub_types_of(kind);
            if !types.is_empty() {
                let _ = self.request_sub(&[(market::US, code)], &types, true).await;
            }
        }
        self.emit_state().await;
        match conn.serve(self, rx).await {
            ServeOutcome::Stopped => RunOutcome::Stopped,
            ServeOutcome::Error(msg) => {
                {
                    let mut sh = self.shared.lock().await;
                    sh.state = "RECONNECTING";
                    sh.error = None;
                    sh.warning = Some(format!("Moomoo connection dropped: {msg}"));
                    sh.connected_at = None;
                    sh.has_realtime = false;
                    sh.quote_right = "NONE".to_string();
                    sh.order_book_capable = false;
                    sh.quote_cells.clear();
                    sh.last_activity = Some(now_ms());
                }
                self.emit_state().await;
                RunOutcome::Reconnect
            }
        }
    }

    async fn handle_incoming(&self, frame: Frame) {
        let activity = now_ms();
        {
            let mut sh = self.shared.lock().await;
            sh.last_activity = Some(activity);
        }
        if frame.serial_no != 0 {
            let slot = {
                let mut sh = self.shared.lock().await;
                sh.pending.remove(&frame.serial_no)
            };
            if let Some(slot) = slot {
                match slot {
                    Pending::Internal => {
                        if frame.proto_id == proto_id::QOT_GET_SECURITY_SNAPSHOT {
                            if let Ok(env) = parse_response_envelope(&frame.body) {
                                if env.ret_type == 0 {
                                    if let Some(s2c) = &env.s2c {
                                        self.apply_snapshot_list(s2c).await;
                                    }
                                }
                            }
                        }
                    }
                    Pending::User(tx) => {
                        let result = parse_response_envelope(&frame.body)
                            .map(RawResponse::from)
                            .map_err(|e| SessionError::Wire(e.to_string()));
                        let _ = tx.send(result);
                    }
                }
                return;
            }
        }
        match frame.proto_id {
            proto_id::NOTIFY => {
                if let Ok(env) = parse_response_envelope(&frame.body) {
                    if env.ret_type != 0 {
                        let msg = env_error(&env);
                        let mut sh = self.shared.lock().await;
                        sh.warning = Some(msg);
                    }
                    self.emit_state().await;
                }
            }
            proto_id::QOT_UPDATE_BASIC_QOT => {
                if let Ok(s2c) = parse_basic_qot_list_s2c(&frame.body) {
                    let mut changed = false;
                    for q in s2c.qots {
                        let code = security_symbol(&q.security);
                        {
                            let mut sh = self.shared.lock().await;
                            let cell = sh.quote_cells.entry(code.clone()).or_default();
                            if q.cur_price > 0.0 {
                                cell.last = q.cur_price;
                                cell.ts = if q.update_timestamp > 0.0 { (q.update_timestamp * 1000.0) as i64 } else { activity };
                            }
                            sh.has_realtime = true;
                            if sh.quote_right != "LV2" && sh.quote_right != "LV3" {
                                sh.quote_right = "LV1".to_string();
                            }
                            changed = true;
                        }
                        self.emit_quote_if_ready(code).await;
                    }
                    if changed {
                        self.emit_state().await;
                    }
                }
            }
            proto_id::QOT_UPDATE_TICKER => {
                if let Ok(s2c) = parse_ticker_s2c(&frame.body) {
                    let code = security_symbol(&s2c.security);
                    // A ticker push is a BATCH of prints. Every entry with a real price
                    // is its own Time & Sales print (own size/timestamp/condition/dir).
                    // The quote cell advances to the LAST real print (newest), while
                    // T&S emits every print — never collapsing the batch to one.
                    let prints = ticker_prints(&code, &s2c.tickers, activity);
                    let mut last_cell: Option<(f64, i64, i64)> = None;
                    for (t, trade) in prints {
                        last_cell = Some((t.price, t.volume, trade.timestamp_ms));
                        let _ = self.app.emit("moomoo:trade", trade);
                    }
                    if let Some((price, size, ts)) = last_cell {
                        {
                            let mut sh = self.shared.lock().await;
                            let cell = sh.quote_cells.entry(code.clone()).or_default();
                            cell.last = price;
                            cell.last_size = size;
                            cell.ts = ts;
                            sh.has_realtime = true;
                            if sh.quote_right != "LV2" && sh.quote_right != "LV3" {
                                sh.quote_right = "LV1".to_string();
                            }
                        }
                        self.emit_quote_if_ready(code).await;
                    }
                    self.emit_state().await;
                }
            }
            proto_id::QOT_UPDATE_ORDER_BOOK => {
                if let Ok(s2c) = parse_order_book_s2c(&frame.body) {
                    let code = security_symbol(&s2c.security);
                    let timestamp = if s2c.svr_recv_time_timestamp > 0.0 {
                        (s2c.svr_recv_time_timestamp * 1000.0) as i64
                    } else {
                        activity
                    };
// ORDER_BOOK pushes are INCREMENTAL: merge the changed levels into
                    // the maintained per-symbol book (volume 0 = level drained → remove),
                    // then emit a FULL coherent book — never the partial push subset.
                    let (asks, bids, best_ask, best_bid) = {
                        let mut sh = self.shared.lock().await;
                        sh.has_realtime = true;
                        sh.quote_right = "LV2".to_string();
                        sh.order_book_capable = true;
                        let book = sh.orderbooks.entry(code.clone()).or_default();
                        book.updated_at = timestamp;
                        merge_order_book_update(book, &s2c.asks, &s2c.bids);
                        let best_ask = book.asks.iter().next().map(|(_, r)| (r.price, r.volume));
                        let best_bid = book.bids.iter().next_back().map(|(_, r)| (r.price, r.volume));
                        let asks: Vec<MoomooOrderBookLevel> = book
                            .asks
                            .iter()
                            .take(SLICE_BOOK_MAX)
                            .map(|(_, r)| MoomooOrderBookLevel { price: r.price, size: r.volume, order_count: Some(r.order_count), exchange: None })
                            .collect();
                        let bids: Vec<MoomooOrderBookLevel> = book
                            .bids
                            .iter()
                            .rev()
                            .take(SLICE_BOOK_MAX)
                            .map(|(_, r)| MoomooOrderBookLevel { price: r.price, size: r.volume, order_count: Some(r.order_count), exchange: None })
                            .collect();
                        (asks, bids, best_ask, best_bid)
                    };
                    // Best ask = lowest ask; best bid = highest bid. Keep the Level 1
                    // quote cells in lock-step with the real book.
                    if let (Some((a, asz)), Some((b, bsz))) = (best_ask, best_bid) {
                        let mut sh = self.shared.lock().await;
                        let cell = sh.quote_cells.entry(code.clone()).or_default();
                        cell.ask = a;
                        cell.ask_size = asz;
                        cell.bid = b;
                        cell.bid_size = bsz;
                    }
                    let _ = self.app.emit("moomoo:depth", MoomooLevel2Depth { symbol: code.clone(), bids, asks, timestamp, source: "Moomoo/OpenD".to_string() });
                    self.emit_quote_if_ready(code).await;
                    self.emit_state().await;
                }
            }
            proto_id::QOT_UPDATE_KL => {
                if let Ok(s2c) = parse_kl_update_s2c(&frame.body) {
                    let code = security_symbol(&s2c.security);
                    let timeframe = if s2c.kl_type == kl_type::DAY { "D".to_string() } else if s2c.kl_type == kl_type::_5_MIN { "5m".to_string() } else { "1m".to_string() };
                    for kl in s2c.kls {
                        if kl.is_blank || kl.timestamp <= 0.0 {
                            continue;
                        }
                        let bar = MoomooBar { symbol: code.clone(), timeframe: timeframe.clone(), timestamp: (kl.timestamp * 1000.0) as i64, open: kl.open_price, high: kl.high_price, low: kl.low_price, close: kl.close_price, volume: kl.volume, vwap: None, trade_count: None };
                        let _ = self.app.emit("moomoo:bar", bar);
                    }
                    let mut sh = self.shared.lock().await;
                    sh.has_realtime = true;
                    drop(sh);
                    self.emit_state().await;
                }
            }
            proto_id::KEEP_ALIVE => {}
            _ => {}
        }
    }

    async fn apply_snapshot_list(&self, s2c: &[u8]) {
        if let Ok(list) = parse_snapshot_list_s2c(s2c) {
            for snap in list.snapshots {
                let code = security_symbol(&snap.security);
                {
                    let mut sh = self.shared.lock().await;
                    let cell = sh.quote_cells.entry(code.clone()).or_default();
                    if snap.cur_price > 0.0 {
                        cell.last = snap.cur_price;
                    }
                    if snap.bid_price > 0.0 {
                        cell.bid = snap.bid_price;
                        cell.bid_size = snap.bid_vol;
                    }
                    if snap.ask_price > 0.0 {
                        cell.ask = snap.ask_price;
                        cell.ask_size = snap.ask_vol;
                    }
                    if snap.update_timestamp > 0.0 {
                        cell.ts = (snap.update_timestamp * 1000.0) as i64;
                    }
                    sh.has_realtime = true;
                    if sh.quote_right != "LV2" && sh.quote_right != "LV3" {
                        sh.quote_right = "LV1".to_string();
                    }
                }
                self.emit_quote_if_ready(code).await;
            }
            self.emit_state().await;
        }
    }

    async fn emit_quote_if_ready(&self, code: String) {
        let quote = {
            let sh = self.shared.lock().await;
            let cell = sh.quote_cells.get(&code).cloned().unwrap_or_default();
            if cell.bid > 0.0 && cell.ask > 0.0 && cell.last > 0.0 {
                Some(MoomooQuote { symbol: code, bid: cell.bid, ask: cell.ask, bid_size: cell.bid_size, ask_size: cell.ask_size, last: cell.last, last_size: cell.last_size, timestamp_ms: cell.ts })
            } else {
                None
            }
        };
        if let Some(q) = quote {
            let _ = self.app.emit("moomoo:quote", q);
        }
    }

    pub async fn snapshot(&self) -> MoomooStreamSnapshot {
        let sh = self.shared.lock().await;
        self.build_snapshot(&sh).await
    }

    async fn build_snapshot(&self, sh: &Shared) -> MoomooStreamSnapshot {
        MoomooStreamSnapshot {
            state: sh.state.to_string(),
            gateway_host: GATEWAY_HOST.to_string(),
            gateway_port: GATEWAY_PORT,
            entitlement_feed: if sh.has_realtime { "REALTIME".to_string() } else { "NONE".to_string() },
            quote_right: sh.quote_right.clone(),
            order_book_capable: sh.order_book_capable,
            subscribed_symbols: sh.subscribed.keys().cloned().collect(),
            connected_at_ms: sh.connected_at,
            last_activity_ms: sh.last_activity,
            error_message: sh.error.clone(),
            warning_message: sh.warning.clone(),
            session_phase: sh.session_phase.clone(),
            stale_after_ms: 10_000,
        }
    }

    async fn emit_state(&self) {
        let snap = self.snapshot().await;
        let _ = self.app.emit("moomoo:state", snap);
    }

    pub async fn get_bars(&self, symbol: &str) -> Result<MoomooBarBootstrap, String> {
        let (_, code) = normalize_security(symbol).map_err(|e| e.to_string())?;
        let sec = Security { market: market::US, code: code.clone() };
        let end = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string();
        let begin = "2024-01-01 00:00:00".to_string();

        // OpenD gates QOT_GET_KL on a matching KL subscription ("please subscribe to
        // KL_1Min/KL_5Min/KL_Day data first"). Subscribe the KL sub_types before any
        // 1m/5m/D request so GetRealtimeKL (recent_kl) is admitted and QOT_UPDATE_KL
        // pushes begin streaming. Best-effort: history_kl still works without it.
        match self.subscribe_bars(&code).await {
            Ok(snap) => eprintln!(
                "[paper-party body] bars_subscribe sym={} OK subscribed_symbols={:?}",
                code, snap.subscribed_symbols
            ),
            Err(e) => eprintln!("[paper-party body] bars_subscribe sym={} ERR {}", code, e),
        }

        // 1m: real RequestHistoryKL over a recent window, then merge same-ts-dedupe with
        // the subscription-cache KL (GetKL). Timestamp collisions: later cache bar wins.
        let mut errors: Vec<MoomooBarError> = Vec::new();
        let one = match self.history_kl_1m(&sec, &end).await {
            Ok(hist) => {
                let live = self.recent_kl(&sec, kl_type::_1_MIN, 400).await.unwrap_or_default();
                let merged = merge_kl_bars(hist, live, 800);
                if merged.is_empty() {
                    errors.push(MoomooBarError {
                        timeframe: "1m".to_string(),
                        detail: "1m RequestHistoryKL window produced no usable bars".to_string(),
                    });
                }
                merged
            }
            Err(e) => {
                eprintln!("[paper-party body] 1m history ERR {e} -> fallback recent_kl KL_1Min");
                match self.recent_kl(&sec, kl_type::_1_MIN, 800).await {
                    Ok(fallback) => {
                        if fallback.is_empty() {
                            errors.push(MoomooBarError {
                                timeframe: "1m".to_string(),
                                detail: format!("1m RequestHistoryKL failed: {e}; GetKL fallback empty"),
                            });
                        }
                        fallback
                    }
                    Err(fe) => {
                        errors.push(MoomooBarError {
                            timeframe: "1m".to_string(),
                            detail: format!("1m RequestHistoryKL failed: {e}; GetKL fallback failed: {fe}"),
                        });
                        Vec::new()
                    }
                }
            }
        };
        let five = match self.history_kl(&sec, kl_type::_5_MIN, &begin, &end, 780).await {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[paper-party body] 5m history ERR {e} -> fallback recent_kl KL_5Min");
                match self.recent_kl(&sec, kl_type::_5_MIN, 312).await {
                    Ok(fallback) => {
                        if fallback.is_empty() {
                            errors.push(MoomooBarError {
                                timeframe: "5m".to_string(),
                                detail: format!("5m RequestHistoryKL failed: {e}; GetKL fallback empty"),
                            });
                        }
                        fallback
                    }
                    Err(fe) => {
                        errors.push(MoomooBarError {
                            timeframe: "5m".to_string(),
                            detail: format!("5m RequestHistoryKL failed: {e}; GetKL fallback failed: {fe}"),
                        });
                        Vec::new()
                    }
                }
            }
        };
        let daily = match self.history_kl(&sec, kl_type::DAY, &begin, &end, 1_000).await {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[paper-party body] D history ERR {e} -> fallback recent_kl KL_Day");
                match self.recent_kl(&sec, kl_type::DAY, 90).await {
                    Ok(fallback) => {
                        if fallback.is_empty() {
                            errors.push(MoomooBarError {
                                timeframe: "D".to_string(),
                                detail: format!("D RequestHistoryKL failed: {e}; GetKL fallback empty"),
                            });
                        }
                        fallback
                    }
                    Err(fe) => {
                        errors.push(MoomooBarError {
                            timeframe: "D".to_string(),
                            detail: format!("D RequestHistoryKL failed: {e}; GetKL fallback failed: {fe}"),
                        });
                        Vec::new()
                    }
                }
            }
        };
        Ok(MoomooBarBootstrap { symbol: code.clone(), one_minute_bars: one, five_minute_bars: five, daily_bars: daily, errors })
    }

    /// Real 1m K-line history via RequestHistoryKL over a recent (lightweight) window.
    /// Walks forward time-page-by-time-page (begin = latest bar ts + 1min) until the
    /// window is exhausted or the current max is reached; keeps the LATEST bars.
    async fn history_kl_1m(&self, sec: &Security, end: &str) -> Result<Vec<MoomooBar>, String> {
        let max: i64 = 800;
        let begin = (chrono::Utc::now() - chrono::Duration::days(10))
            .format("%Y-%m-%d %H:%M:%S")
            .to_string();
        let mut cursor = begin;
        let mut all: Vec<MoomooBar> = Vec::new();
        let mut pages = 0;
        loop {
            pages += 1;
            let body = encode_request_history_kl(sec, kl_type::_1_MIN, &cursor, end, max);
            let env = self.rpc(proto_id::QOT_REQUEST_HISTORY_KL, body).await.map_err(|e| e.to_string())?;
            let raw_ret_type = env.ret_type;
            let raw_err_code = env.err_code;
            let raw_ret_msg = env.ret_msg.clone();
            let raw_body_len = env.s2c.as_ref().map(|b| b.len()).unwrap_or(0);
            let probe = env.s2c.as_deref().map(parse_kl_s2c);
            let probe_report = match &probe {
                Some(Ok(parsed)) => format!("BYPA_SS_DECODE=OK KL_COUNT={} NEXT_KL={:?}", parsed.kls.len(), parsed.next_kl_time.as_deref().map(|s| format!("{} bytes", s.len()))),
                Some(Err(e)) => {
                    let hex = env.s2c.as_deref().map(|b| {
                        let n = b.len().min(96);
                        b[..n].iter().map(|x| format!("{x:02X}")).collect::<Vec<_>>().join(" ")
                    }).unwrap_or_default();
                    format!("BYPA_SS_DECODE=ERR {} HEX={}", e, hex)
                }
                None => "BYPA_SS_DECODE=NO_BODY".to_string(),
            };
            eprintln!("[paper-party body] history_kl_1m sym={} page={} cursor={} reqlines={} ret={} err={} msg={:?} body_len={} {}", sec.code, pages, cursor, max, raw_ret_type, raw_err_code, raw_ret_msg, raw_body_len, probe_report);
            if raw_ret_type != 0 {
                let msg = if !raw_ret_msg.is_empty() {
                    raw_ret_msg.clone()
                } else if raw_err_code != 0 {
                    format!("Moomoo error code {}", raw_err_code)
                } else {
                    format!("Moomoo error code {}", raw_ret_type)
                };
                return Err(format!("GetHistoryKL 1m ret={} msg={msg}", raw_ret_type));
            }
            let s2c = env.s2c.as_deref().ok_or_else(|| format!("GetHistoryKL 1m empty payload (ret={} msg={:?})", raw_ret_type, raw_ret_msg))?;
            let parsed = parse_kl_s2c(s2c).map_err(|e| e.to_string())?;
            let got = to_bars(sec, kl_type::_1_MIN, parsed.kls.clone());
            let got_n = got.len();
            all.extend(got);
            all.sort_by_key(|b| b.timestamp);
            all.dedup_by_key(|b| b.timestamp);
            // RequestHistoryKL ascends from the window start; page the newest+1min
            // forward until the range is exhausted, then keep the LATEST bars.
            let newest = all.iter().map(|b| b.timestamp).max().unwrap_or(0);
            if newest == 0 || got_n == 0 {
                break;
            }
            cursor = (chrono::DateTime::from_timestamp_millis(newest + 60_000).unwrap_or(chrono::Utc::now()))
                .format("%Y-%m-%d %H:%M:%S")
                .to_string();
            if pages >= 12 || all.len() > max as usize * 3 {
                break;
            }
        }
        // Walked window from its start; keep the LATEST bars.
        if all.len() > max as usize {
            all = all[all.len() - max as usize..].to_vec();
        }
        Ok(all)
    }

    async fn history_kl(&self, sec: &Security, kl_type: i64, begin: &str, end: &str, max: i64) -> Result<Vec<MoomooBar>, String> {
        let body = encode_request_history_kl(sec, kl_type, begin, end, max);
        let env = self.rpc(proto_id::QOT_REQUEST_HISTORY_KL, body).await.map_err(|e| e.to_string())?;
        let raw_ret_type = env.ret_type;
        let raw_err_code = env.err_code;
        let raw_ret_msg = env.ret_msg.clone();
        let raw_body_len = env.s2c.as_ref().map(|b| b.len()).unwrap_or(0);
        let probe = env.s2c.as_deref().map(parse_kl_s2c);
        let probe_report = match &probe {
            Some(Ok(parsed)) => format!("BYPA_SS_DECODE=OK KL_COUNT={}", parsed.kls.len()),
            Some(Err(e)) => {
                let hex = env.s2c.as_deref().map(|b| {
                    let n = b.len().min(96);
                    b[..n].iter().map(|x| format!("{x:02X}")).collect::<Vec<_>>().join(" ")
                }).unwrap_or_default();
                format!("BYPA_SS_DECODE=ERR {} HEX={}", e, hex)
            }
            None => "BYPA_SS_DECODE=NO_BODY".to_string(),
        };
        eprintln!("[paper-party body] history_kl sym={} reqlines={} ret={} err={} msg={:?} body_len={} {}", sec.code, max, raw_ret_type, raw_err_code, raw_ret_msg, raw_body_len, probe_report);
        eprintln!("[paper-party history raw] history_kl s2c ret={} err={}", raw_ret_type, raw_err_code);
        let s2c = env.ok_s2c().map_err(|e| e.to_string())?;
        let parsed = parse_kl_s2c(s2c).map_err(|e| e.to_string())?;
        Ok(to_bars(sec, kl_type, parsed.kls))
    }

    async fn recent_kl(&self, sec: &Security, kl_type: i64, num: i64) -> Result<Vec<MoomooBar>, String> {
        let body = encode_get_kl(sec, kl_type, num);
        let env = self.rpc(proto_id::QOT_GET_KL, body).await.map_err(|e| e.to_string())?;
        let raw_ret_type = env.ret_type;
        let raw_err_code = env.err_code;
        let raw_ret_msg = env.ret_msg.clone();
        let raw_body_len = env.s2c.as_ref().map(|b| b.len()).unwrap_or(0);
        let probe = env.s2c.as_deref().map(parse_kl_s2c);
        let probe_report = match &probe {
            Some(Ok(parsed)) => format!("BYPA_SS_DECODE=OK KL_COUNT={}", parsed.kls.len()),
            Some(Err(e)) => {
                let hex = env.s2c.as_deref().map(|b| {
                    let n = b.len().min(96);
                    b[..n].iter().map(|x| format!("{x:02X}")).collect::<Vec<_>>().join(" ")
                }).unwrap_or_default();
                format!("BYPA_SS_DECODE=ERR {} HEX={}", e, hex)
            }
            None => "BYPA_SS_DECODE=NO_BODY".to_string(),
        };
        eprintln!("[paper-party body] recent_kl sym={} num={} ret={} err={} msg={:?} body_len={} {}", sec.code, num, raw_ret_type, raw_err_code, raw_ret_msg, raw_body_len, probe_report);
        eprintln!("[paper-party history raw] recent_kl s2c ret={} err={}", raw_ret_type, raw_err_code);
        let s2c = env.ok_s2c().map_err(|e| e.to_string())?;
        let parsed = parse_kl_s2c(s2c).map_err(|e| e.to_string())?;
        Ok(to_bars(sec, kl_type, parsed.kls))
    }

    pub async fn get_snapshot(&self, symbol: &str) -> Result<MoomooSnapshot, String> {
        let (_, code) = normalize_security(symbol).map_err(|e| e.to_string())?;
        let sec = Security { market: market::US, code: code.clone() };
        let env = self.rpc(proto_id::QOT_GET_SECURITY_SNAPSHOT, encode_get_security_snapshot(&[sec.clone()])).await.map_err(|e| e.to_string())?;
        let s2c = env.ok_s2c().map_err(|e| e.to_string())?;
        let list = parse_snapshot_list_s2c(s2c).map_err(|e| e.to_string())?;
        let base = list.snapshots.first().cloned().unwrap_or(SnapshotBasic {
            security: sec.clone(),
            cur_price: 0.0,
            bid_price: 0.0,
            ask_price: 0.0,
            bid_vol: 0,
            ask_vol: 0,
            high_price: 0.0,
            open_price: 0.0,
            low_price: 0.0,
            last_close_price: 0.0,
            volume: 0,
            turnover: 0.0,
            update_timestamp: 0.0,
        });
        let daily = self.recent_kl(&sec, kl_type::DAY, 2).await.unwrap_or_default();
        let minute = self.recent_kl(&sec, kl_type::_1_MIN, 1).await.unwrap_or_default();
        let daily_bar = daily.last().cloned();
        let prev_daily = if daily.len() >= 2 { daily.get(daily.len() - 2).cloned() } else { None };
        let minute_bar = minute.last().cloned();
        let last_quote = if base.bid_price > 0.0 && base.ask_price > 0.0 {
            Some(MoomooQuote { symbol: code.clone(), bid: base.bid_price, ask: base.ask_price, bid_size: base.bid_vol, ask_size: base.ask_vol, last: base.cur_price, last_size: 0, timestamp_ms: (base.update_timestamp * 1000.0) as i64 })
        } else {
            None
        };
        Ok(MoomooSnapshot {
            symbol: code.clone(),
            last_trade_price: if base.cur_price > 0.0 { Some(base.cur_price) } else { None },
            last_trade_time_ms: if base.update_timestamp > 0.0 { Some((base.update_timestamp * 1000.0) as i64) } else { None },
            last_quote,
            minute_bar,
            daily_bar,
            prev_daily_bar: prev_daily,
        })
    }
}

fn sub_types_of(kind: SubKind) -> Vec<i64> {
    let mut v = Vec::new();
    if kind.basic {
        v.push(sub_type::BASIC);
        v.push(sub_type::TICKER);
    }
    if kind.bars {
        v.push(sub_type::KL_1_MIN);
        v.push(sub_type::KL_5_MIN);
        v.push(sub_type::KL_DAY);
    }
    if kind.depth {
        v.push(sub_type::ORDER_BOOK);
    }
    v
}

/// Convert a `QOT_UPDATE_TICKER` batch into one `MoomooTrade` per REAL print,
/// preserving each print's own size/timestamp/condition/direction. Zero-price entries
/// are dropped (blank frames); the caller advances the L1 tape from the LAST kept
/// print while fanning EVERY kept print out to Time & Sales.
fn ticker_prints<'a>(code: &'a str, tickers: &'a [Ticker], activity: i64) -> Vec<(&'a Ticker, MoomooTrade)> {
    tickers
        .iter()
        .filter(|t| t.price > 0.0)
        .map(|t| {
            let ts = if t.timestamp > 0.0 {
                (t.timestamp * 1000.0) as i64
            } else {
                activity
            };
            let trade = MoomooTrade {
                symbol: code.to_string(),
                price: t.price,
                size: t.volume,
                exchange: None,
                condition: ticker_type_name(t.ticker_type).map(|s| s.to_string()),
                direction: if t.dir != 0 { Some(t.dir) } else { None },
                timestamp_ms: ts,
            };
            (t, trade)
        })
        .collect()
}

fn to_bars(sec: &Security, kl_type_i: i64, kls: Vec<KLine>) -> Vec<MoomooBar> {
    let timeframe = if kl_type_i == kl_type::DAY { "D".to_string() } else if kl_type_i == kl_type::_5_MIN { "5m".to_string() } else { "1m".to_string() };
    let code = security_symbol(sec);
    let mut bars: Vec<MoomooBar> = kls
        .into_iter()
        .filter(|kl| !kl.is_blank && kl.timestamp > 0.0)
        .map(|kl| MoomooBar {
            symbol: code.clone(),
            timeframe: timeframe.clone(),
            timestamp: (kl.timestamp * 1000.0) as i64,
            open: kl.open_price,
            high: kl.high_price,
            low: kl.low_price,
            close: kl.close_price,
            volume: kl.volume,
            vwap: None,
            trade_count: None,
        })
        .collect();
    bars.sort_by_key(|b| b.timestamp);
    bars
}

/// Merge a historical series with a live subscription-cache series; on timestamp
/// collision the live (later, fresher) bar wins. Result sorted + capped at `max`.
fn merge_kl_bars(mut hist: Vec<MoomooBar>, live: Vec<MoomooBar>, max: usize) -> Vec<MoomooBar> {
    let mut by_ts: std::collections::BTreeMap<i64, MoomooBar> = std::collections::BTreeMap::new();
    for bar in hist.drain(..) {
        by_ts.insert(bar.timestamp, bar);
    }
    for bar in live {
        by_ts.insert(bar.timestamp, bar);
    }
    let mut out: Vec<MoomooBar> = by_ts.into_values().collect();
    if out.len() > max {
        let skip = out.len() - max;
        out = out[skip..].to_vec();
    }
    out
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

enum RunOutcome {
    Stopped,
    Reconnect,
    Failed(String),
}

enum ServeOutcome {
    Stopped,
    Error(String),
}

struct Conn {
    rd: tokio::net::tcp::OwnedReadHalf,
    wr: tokio::net::tcp::OwnedWriteHalf,
    keepalive: Duration,
}

async fn open_connection(client: &Client) -> Result<Conn, String> {
    let addr = format!("{GATEWAY_HOST}:{GATEWAY_PORT}");
    let stream = TcpStream::connect(&addr)
        .await
        .map_err(|e| format!("Cannot reach Moomoo OpenD gateway at {addr}: {e}"))?;
    let (mut rd, mut wr) = stream.into_split();

    let body = encode_init_connect(CLIENT_ID, CLIENT_VERSION, true, PROTO_FMT_PROTOBUF as i64);
    let frame = build_frame(proto_id::INIT_CONNECT, next_serial(), &body);
    wr.write_all(&frame).await.map_err(|e| e.to_string())?;
    let init_frame = recv_frame(&mut rd, Duration::from_secs(10)).await?;
    let env = parse_response_envelope(&init_frame.body).map_err(|e| e.to_string())?;
    if env.ret_type != 0 {
        return Err(env_error(&env));
    }
    let info = parse_init_connect_s2c(env.s2c.as_deref().ok_or_else(|| "InitConnect response missing payload".to_string())?)
        .map_err(|e| e.to_string())?;
    let keepalive = if info.keep_alive_interval > 0 {
        Duration::from_millis(((info.keep_alive_interval as u64) * 1000) / 2).max(Duration::from_secs(5))
    } else {
        Duration::from_secs(30)
    };

    let gs_body = encode_get_global_state(0);
    let gs_frame = build_frame(proto_id::GET_GLOBAL_STATE, next_serial(), &gs_body);
    wr.write_all(&gs_frame).await.map_err(|e| e.to_string())?;
    if let Ok(gs_frame) = recv_frame(&mut rd, Duration::from_secs(10)).await {
        if let Ok(gs_env) = parse_response_envelope(&gs_frame.body) {
            if gs_env.ret_type == 0 {
                if let Some(s2c) = &gs_env.s2c {
                    if let Ok(gs) = parse_global_state_s2c(s2c) {
                        let mut sh = client.shared.lock().await;
                        sh.market_us = gs.market_us;
                        sh.session_phase = Some(session_phase_from_us_state(gs.market_us).to_string());
                        sh.server_ver = Some(gs.server_ver);
                        if !gs.qot_logined {
                            sh.warning = Some("OpenD reports quote login not yet established".to_string());
                        }
                    }
                }
            } else {
                let mut sh = client.shared.lock().await;
                sh.warning = Some(env_error(&gs_env));
            }
        }
    }

    let sub_body = encode_get_sub_info();
    let sub_frame = build_frame(proto_id::QOT_GET_SUB_INFO, next_serial(), &sub_body);
    wr.write_all(&sub_frame).await.map_err(|e| e.to_string())?;
    if let Ok(sub_frame) = recv_frame(&mut rd, Duration::from_secs(10)).await {
        if let Ok(sub_env) = parse_response_envelope(&sub_frame.body) {
            if sub_env.ret_type == 0 {
                if let Some(s2c) = sub_env.s2c {
                    let _ = parse_sub_info_s2c(&s2c);
                }
            }
        }
    }

    Ok(Conn { rd, wr, keepalive })
}

async fn recv_frame(rd: &mut tokio::net::tcp::OwnedReadHalf, timeout: Duration) -> Result<Frame, String> {
    let mut buf = Vec::new();
    let deadline = Instant::now() + timeout;
    loop {
        if let Some((frame, _)) = crate::moomoo::protocol::parse_frame(&buf).map_err(|_| "Moomoo gateway sent malformed data".to_string())? {
            return Ok(frame);
        }
        let remain = deadline.saturating_duration_since(Instant::now());
        if remain.is_zero() {
            return Err("Moomoo gateway timed out during handshake".to_string());
        }
        let mut chunk = [0u8; 4096];
        let n = tokio::time::timeout(remain, rd.read(&mut chunk))
            .await
            .map_err(|_| "Moomoo gateway timed out during handshake".to_string())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("Moomoo gateway closed the connection during handshake".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

impl Conn {
    async fn serve(mut self, client: &Client, rx: &mut mpsc::UnboundedReceiver<OutMsg>) -> ServeOutcome {
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        let mut keep_tick = tokio::time::interval(self.keepalive);
        keep_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                msg = rx.recv() => {
                    match msg {
                        Some(OutMsg::Stop) => return ServeOutcome::Stopped,
                        Some(OutMsg::Frame(bytes)) => {
                            if self.wr.write_all(&bytes).await.is_err() {
                                return ServeOutcome::Error("failed to write to Moomoo gateway".to_string());
                            }
                        }
                        None => return ServeOutcome::Stopped,
                    }
                }
                _ = keep_tick.tick() => {
                    let body = encode_keep_alive(now_ms());
                    let frame = build_frame(proto_id::KEEP_ALIVE, 0, &body);
                    if self.wr.write_all(&frame).await.is_err() {
                        return ServeOutcome::Error("failed to write keepalive to Moomoo gateway".to_string());
                    }
                }
                read_res = self.rd.read(&mut chunk) => {
                    match read_res {
                        Ok(0) => return ServeOutcome::Error("Moomoo gateway closed the connection".to_string()),
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            loop {
                                match crate::moomoo::protocol::parse_frame(&buf) {
                                    Ok(Some((frame, consumed))) => {
                                        buf.drain(..consumed);
                                        client.handle_incoming(frame).await;
                                    }
                                    Ok(None) => break,
                                    Err(FrameError::TooLarge) => return ServeOutcome::Error("frame too large".to_string()),
                                    Err(FrameError::BadMagic) => return ServeOutcome::Error("bad frame magic".to_string()),
                                }
                            }
                        }
                        Err(e) => return ServeOutcome::Error(format!("Moomoo connection read error: {e}")),
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod order_book_tests {
    use super::*;

    fn level(price: f64, volume: i64, order_count: i32) -> OrderBook {
        OrderBook { price, volume, order_count }
    }

    #[test]
    fn merge_accumulates_a_full_book_from_incremental_updates() {
        let mut book = OrderBookSession::default();
        // Push 1: three ask levels + a best bid.
        merge_order_book_update(
            &mut book,
            &[level(100.00, 500, 2), level(100.01, 300, 1), level(100.02, 900, 3)],
            &[level(99.99, 800, 4)],
        );
        assert_eq!(book.asks.len(), 3);
        assert_eq!(book.bids.len(), 1);
        // Incremental update only touches the 100.01 level.
        merge_order_book_update(&mut book, &[level(100.01, 350, 2)], &[]);
        assert_eq!(book.asks.len(), 3, "unmentioned levels must be retained");
        assert_eq!(book.asks.get(&book_key(100.01)).unwrap().volume, 350);
        // New price level added later.
        merge_order_book_update(&mut book, &[level(99.99, 1500, 5)], &[level(99.98, 200, 1)]);
        assert_eq!(book.asks.len(), 4);
        assert_eq!(book.bids.len(), 2);
        // Best ask is the LOWEST price; best bid is the HIGHEST price.
        let best_ask = book.asks.iter().next().map(|(_, r)| r.price).unwrap();
        let best_bid = book.bids.iter().next_back().map(|(_, r)| r.price).unwrap();
        assert_eq!(best_ask, 99.99);
        assert_eq!(best_bid, 99.99);
    }

    #[test]
    fn merge_removes_levels_when_volume_drains_to_zero() {
        let mut book = OrderBookSession::default();
        merge_order_book_update(
            &mut book,
            &[level(100.05, 1200, 6), level(100.10, 700, 2)],
            &[level(99.95, 400, 1)],
        );
        // The best ask fills completely → the level must disappear from the book.
        merge_order_book_update(&mut book, &[level(100.05, 0, 0)], &[]);
        assert_eq!(book.asks.len(), 1);
        assert!(book.asks.contains_key(&book_key(100.10)));
        assert!(!book.asks.contains_key(&book_key(100.05)));
        // The best bid also disappears.
        merge_order_book_update(&mut book, &[], &[level(99.95, 0, 0)]);
        assert!(book.bids.is_empty());
    }

    #[test]
    fn merge_tolerates_float_wobble_for_the_same_level() {
        let mut book = OrderBookSession::default();
        merge_order_book_update(&mut book, &[level(123.4567, 100, 1)], &[]);
        merge_order_book_update(&mut book, &[level(123.45673, 200, 1)], &[]);
        assert_eq!(book.asks.len(), 1, "same price keyed identically despite float wobble");
        assert_eq!(book.asks.get(&book_key(123.4567)).unwrap().volume, 200);
        assert_eq!(book.asks.get(&book_key(123.45673)).unwrap().volume, 200);
    }
}

#[cfg(test)]
mod ticker_tests {
    use super::*;

    fn tkt(dir: i64, price: f64, volume: i64, ttype: i64, timestamp: f64) -> Ticker {
        Ticker {
            time: String::new(),
            sequence: 0,
            dir,
            price,
            volume,
            ticker_type: ttype,
            timestamp,
        }
    }

    #[test]
    fn ticker_batch_yields_one_print_per_real_entry() {
        let ticks = [
            tkt(1, 225.00, 100, 1, 1234.5),
            tkt(2, 225.02, 350, 1, 1234.6),
            // Blank/zero-price entries (closed-market frames) must be dropped.
            tkt(0, 0.0, 0, 1, 0.0),
        ];
        let prints = ticker_prints("NVDA", &ticks, 999_000);
        assert_eq!(prints.len(), 2, "zero-price entries are never printed");
        assert_eq!(prints[0].1.price, 225.00);
        assert_eq!(prints[0].1.size, 100);
        assert_eq!(prints[0].1.direction, Some(1));
        assert_eq!(prints[0].1.timestamp_ms, 1_234_500);
        assert_eq!(prints[1].1.price, 225.02);
        assert_eq!(prints[1].1.size, 350);
        assert_eq!(prints[1].1.direction, Some(2));
        assert_eq!(prints[1].1.timestamp_ms, 1_234_600);
        assert!(prints[0].1.timestamp_ms != prints[1].1.timestamp_ms, "per-print timestamps preserved");
    }

    #[test]
    fn ticker_absent_metadata_is_never_synthesized() {
        let ticks = [tkt(0, 100.0, 50, 1, 1.0)];
        let prints = ticker_prints("AAPL", &ticks, 999_000);
        assert_eq!(prints.len(), 1);
        assert_eq!(prints[0].1.direction, None, "no direction metadata means None, never invented");
        assert_eq!(prints[0].1.condition.as_deref(), Some("Automatch"));
        assert_eq!(prints[0].1.exchange, None);
    }

    #[test]
    fn ticker_empty_batch_yields_no_prints() {
        assert!(ticker_prints("TSLA", &[], 7).is_empty());
    }
}
