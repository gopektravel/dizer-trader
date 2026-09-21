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
        self.modify_subscription(symbol, false, false).await
    }

    pub async fn subscribe_depth(&self, symbol: &str) -> Result<MoomooStreamSnapshot, String> {
        self.modify_subscription(symbol, true, true).await
    }

    pub async fn unsubscribe_depth(&self, symbol: &str) -> Result<MoomooStreamSnapshot, String> {
        self.modify_subscription(symbol, true, false).await
    }

    async fn modify_subscription(&self, symbol: &str, depth: bool, want: bool) -> Result<MoomooStreamSnapshot, String> {
        let (market, code) = normalize_security(symbol).map_err(|e| e.to_string())?;
        let old = self.current_sub_kind(&code).await;
        let new = if want {
            SubKind { basic: old.basic || !depth, depth: old.depth || depth }
        } else {
            SubKind { basic: if depth { old.basic } else { false }, depth: if !depth { old.depth } else { false } }
        };
        if new == old {
            return Ok(self.snapshot().await);
        }
        {
            let mut sh = self.shared.lock().await;
            sh.subscribed.insert(code.clone(), new);
        }
        let old_types = sub_types_of(old);
        let new_types = sub_types_of(new);
        let to_add: Vec<i64> = new_types.iter().copied().filter(|t| !old_types.contains(t)).collect();
        let to_remove: Vec<i64> = old_types.iter().copied().filter(|t| !new_types.contains(t)).collect();
        if !to_add.is_empty() {
            if let Err(e) = self.request_sub(&[(market, code.clone())], &to_add, true).await {
                {
                    let mut sh = self.shared.lock().await;
                    sh.subscribed.insert(code.clone(), old);
                }
                return Err(e);
            }
            if new.basic {
                self.warm_basic(&code).await;
            }
        }
        if !to_remove.is_empty() {
            let _ = self.request_sub(&[(market, code.clone())], &to_remove, false).await;
        }
        self.emit_state().await;
        Ok(self.snapshot().await)
    }

    async fn current_sub_kind(&self, code: &str) -> SubKind {
        let sh = self.shared.lock().await;
        sh.subscribed.get(code).copied().unwrap_or(SubKind { basic: false, depth: false })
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
                    let mut price = 0.0;
                    let mut size = 0i64;
                    let mut cond = None;
                    let mut ts = activity;
                    for t in s2c.tickers {
                        if t.price > 0.0 {
                            price = t.price;
                            size = t.volume;
                            cond = ticker_type_name(t.ticker_type).map(|s| s.to_string());
                            if t.timestamp > 0.0 {
                                ts = (t.timestamp * 1000.0) as i64;
                            }
                        }
                    }
                    if price > 0.0 {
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
                        let _ = self.app.emit("moomoo:trade", MoomooTrade { symbol: code.clone(), price, size, exchange: None, condition: cond, timestamp_ms: ts });
                        self.emit_quote_if_ready(code).await;
                    }
                    self.emit_state().await;
                }
            }
            proto_id::QOT_UPDATE_ORDER_BOOK => {
                if let Ok(s2c) = parse_order_book_s2c(&frame.body) {
                    let code = security_symbol(&s2c.security);
                    {
                        let mut sh = self.shared.lock().await;
                        sh.has_realtime = true;
                        sh.quote_right = "LV2".to_string();
                        sh.order_book_capable = true;
                        if let Some(b) = s2c.bids.first() {
                            if b.price > 0.0 {
                                let cell = sh.quote_cells.entry(code.clone()).or_default();
                                cell.bid = b.price;
                                cell.bid_size = b.volume;
                            }
                        }
                        if let Some(a) = s2c.asks.first() {
                            if a.price > 0.0 {
                                let cell = sh.quote_cells.entry(code.clone()).or_default();
                                cell.ask = a.price;
                                cell.ask_size = a.volume;
                            }
                        }
                    }
                    let asks: Vec<MoomooOrderBookLevel> = s2c.asks.iter().map(|a| MoomooOrderBookLevel { price: a.price, size: a.volume, order_count: Some(a.order_count), exchange: None }).collect();
                    let bids: Vec<MoomooOrderBookLevel> = s2c.bids.iter().map(|b| MoomooOrderBookLevel { price: b.price, size: b.volume, order_count: Some(b.order_count), exchange: None }).collect();
                    let timestamp = if s2c.svr_recv_time_timestamp > 0.0 { (s2c.svr_recv_time_timestamp * 1000.0) as i64 } else { activity };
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
        let one = match self.history_kl(&sec, kl_type::_1_MIN, &begin, &end, 800).await {
            Ok(v) => v,
            Err(_) => self.recent_kl(&sec, kl_type::_1_MIN, 320).await.unwrap_or_default(),
        };
        let five = match self.history_kl(&sec, kl_type::_5_MIN, &begin, &end, 780).await {
            Ok(v) => v,
            Err(_) => self.recent_kl(&sec, kl_type::_5_MIN, 312).await.unwrap_or_default(),
        };
        Ok(MoomooBarBootstrap { symbol: code.clone(), one_minute_bars: one, five_minute_bars: five })
    }

    async fn history_kl(&self, sec: &Security, kl_type: i64, begin: &str, end: &str, max: i64) -> Result<Vec<MoomooBar>, String> {
        let body = encode_request_history_kl(sec, kl_type, begin, end, max);
        let env = self.rpc(proto_id::QOT_REQUEST_HISTORY_KL, body).await.map_err(|e| e.to_string())?;
        let s2c = env.ok_s2c().map_err(|e| e.to_string())?;
        let parsed = parse_kl_s2c(s2c).map_err(|e| e.to_string())?;
        Ok(to_bars(sec, kl_type, parsed.kls))
    }

    async fn recent_kl(&self, sec: &Security, kl_type: i64, num: i64) -> Result<Vec<MoomooBar>, String> {
        let body = encode_get_kl(sec, kl_type, num);
        let env = self.rpc(proto_id::QOT_GET_KL, body).await.map_err(|e| e.to_string())?;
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
    if kind.depth {
        v.push(sub_type::ORDER_BOOK);
    }
    v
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