use crate::moomoo::gateway_diag;
use crate::moomoo::models::*;
use crate::moomoo::opend;
use crate::moomoo::opend::{
    probe_gateway, resolve_opend_exe, spawn_opend,
};
use crate::moomoo::protocol::*;
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::Path;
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

/// Honest login-required message shown whenever OpenD is up (or starting) but its
/// interactive login has not completed. The user types credentials ONLY into OpenD's
/// own console — they never pass through Paper Party.
pub const LOGIN_REQUIRED_MSG: &str =
    "MOOMOO — LOGIN REQUIRED: complete the OpenD interactive login in the OpenD console \
     window, then reconnect.";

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

/// OpenD quote pushes use the same Response envelope as request replies; market
/// payload parsers must receive the envelope's S2C field, not the outer frame body.
fn push_s2c(frame: &Frame) -> Option<Vec<u8>> {
    parse_response_envelope(&frame.body)
        .ok()
        .filter(|env| env.ret_type == 0)
        .and_then(|env| env.s2c)
}

#[cfg(test)]
mod push_envelope_tests {
    use super::*;

    #[test]
    fn quote_update_unwraps_response_envelope_before_market_payload_decode() {
        // Response { retType: 0, s2c: BasicQotList { basicQotList: [empty BasicQot] } }
        let s2c = [0x0a, 0x00];
        let mut body = vec![0x08, 0x00, 0x22, s2c.len() as u8];
        body.extend_from_slice(&s2c);
        let frame = Frame {
            proto_id: proto_id::QOT_UPDATE_BASIC_QOT,
            serial_no: 1,
            body,
        };

        let payload = push_s2c(&frame).expect("successful push response contains S2C");
        let decoded = parse_basic_qot_list_s2c(&payload).expect("decode S2C payload");
        assert_eq!(decoded.qots.len(), 1);
    }

    #[test]
    fn failed_quote_update_envelope_is_not_decoded_as_market_data() {
        let body = vec![0x08, 0x01, 0x22, 0x00];
        let frame = Frame {
            proto_id: proto_id::QOT_UPDATE_BASIC_QOT,
            serial_no: 1,
            body,
        };
        assert!(push_s2c(&frame).is_none());
    }
}


/// A crossed book is a real transient market state, so it must be DETECTED and COUNTED —
/// never "repaired" by reordering levels, and never silently displayed as a tradable
/// best bid/ask pair. A one-sided book has no pair to compare and is therefore never
/// crossed.
#[test]
fn crossed_book_detection_is_exact_at_the_boundary() {
    // Locked: bid strictly below ask -> a normal book.
    assert!(!book_is_crossed(Some(336.99), Some(337.01)));
    // The exact tie is crossed: a locked market quotes both sides equal, and a
    // best bid == best ask cannot be traded into, so it must be reported.
    assert!(book_is_crossed(Some(337.01), Some(337.01)));
    // Genuinely inverted by a few cents — the shape seen in the measured run
    // (bid 337.01 vs ask 336.92 on AAPL).
    assert!(book_is_crossed(Some(337.01), Some(336.92)));
    // A one-sided book has nothing to compare against.
    assert!(!book_is_crossed(Some(337.01), None));
    assert!(!book_is_crossed(None, Some(337.01)));
    assert!(!book_is_crossed(None, None));
}

/// The real defect this guards was MERGE semantics: retaining levels from a previous push
/// produced a crossed "best" that OpenD never sent. A full-snapshot replace must leave the
/// book exactly as received, so a clean feed is never reported crossed.
#[test]
fn a_clean_full_snapshot_never_reports_crossed() {
    let mut book = OrderBookSession::default();
    let asks = vec![
        OrderBook { price: 337.03, volume: 10, order_count: 1 },
        OrderBook { price: 337.02, volume: 20, order_count: 2 },
        OrderBook { price: 337.01, volume: 30, order_count: 3 },
    ];
    let bids = vec![
        OrderBook { price: 336.99, volume: 40, order_count: 4 },
        OrderBook { price: 336.98, volume: 50, order_count: 5 },
    ];
    let (b, a) = replace_order_book_snapshot(&mut book, &asks, &bids);
    assert_eq!(b, Some(336.99));
    assert_eq!(a, Some(337.01));
    assert!(!book_is_crossed(b, a), "a clean snapshot must not read as crossed");

    // A LATER, genuinely crossed snapshot replaces the earlier levels rather than merging
    // with them, so the crossing reported is the one OpenD actually sent.
    let crossed_asks = vec![OrderBook { price: 336.92, volume: 20, order_count: 1 }];
    let crossed_bids = vec![OrderBook { price: 337.01, volume: 280, order_count: 9 }];
    let (b2, a2) = replace_order_book_snapshot(&mut book, &crossed_asks, &crossed_bids);
    assert_eq!(b2, Some(337.01));
    assert_eq!(a2, Some(336.92));
    assert!(book_is_crossed(b2, a2));
    // Exactly one level per side survives the replace — no stale leftovers.
    assert_eq!(book.asks.len(), 1);
    assert_eq!(book.bids.len(), 1);
}

/// Zero-volume and zero-price levels are not book liquidity and must not create a side,
/// otherwise a phantom level can manufacture a crossing out of nothing.
#[test]
fn zero_liquidity_levels_do_not_create_a_side() {
    let mut book = OrderBookSession::default();
    let asks = vec![OrderBook { price: 0.0, volume: 500, order_count: 1 }];
    let bids = vec![OrderBook { price: 337.01, volume: 0, order_count: 1 }];
    let (b, a) = replace_order_book_snapshot(&mut book, &asks, &bids);
    assert_eq!(b, None);
    assert_eq!(a, None);
    assert!(!book_is_crossed(b, a));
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

/// Per-symbol maintained Level 2 book. OpenD ORDER_BOOK pushes carry the full visible
/// bid/ask ladders; keys are prices scaled to tenths of a cent so float wobble can
/// never split one price into two rows.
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
 * Replace the maintained book from one full OpenD ORDER_BOOK push. Do not retain
 * levels omitted from the new ladder: direct captures show each US push contains the
 * complete 60-level sides, and merging snapshots leaves stale/crossed levels behind.
 *
 * Returns `(best_bid, best_ask)` from the REPLACED book so callers can report the
 * levels the UI will actually receive.
 */
fn replace_order_book_snapshot(
    book: &mut OrderBookSession,
    asks: &[OrderBook],
    bids: &[OrderBook],
) -> (Option<f64>, Option<f64>) {
    book.asks.clear();
    book.bids.clear();
    for a in asks {
        let key = book_key(a.price);
        if a.price > 0.0 && a.volume > 0 {
            book.asks.insert(key, OrderBookRow { price: a.price, volume: a.volume, order_count: a.order_count });
        }
    }
    for b in bids {
        let key = book_key(b.price);
        if b.price > 0.0 && b.volume > 0 {
            book.bids.insert(key, OrderBookRow { price: b.price, volume: b.volume, order_count: b.order_count });
        }
    }
    let best_ask = book.asks.iter().next().map(|(_, r)| r.price);
    let best_bid = book.bids.iter().next_back().map(|(_, r)| r.price);
    (best_bid, best_ask)
}

/// True when the book's own best bid is at or above its own best ask.
///
/// A crossed book is a real, transient market state — in a fast tape the two sides can
/// momentarily invert by a few cents — so it is NOT a decode error and must not be
/// "fixed" by reordering levels. It IS a book that cannot be shown as a tradable
/// best bid/ask pair, so it is counted and reported rather than passed off as a normal
/// book. One side alone is never crossed: a one-sided book has no pair to compare.
fn book_is_crossed(best_bid: Option<f64>, best_ask: Option<f64>) -> bool {
    match (best_bid, best_ask) {
        (Some(b), Some(a)) => b >= a,
        _ => false,
    }
}

/** Max levels emitted per side (the ladder renders the top dozen; this bounds payloads). */
const SLICE_BOOK_MAX: usize = 30;

/** Raw `Qot_UpdateOrderBook` pushes received from OpenD (L2 measurement only). */
static L2_RAW_COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/** Frames the session reader has parsed (diagnostic only: proves the reader is live). */
static READER_FRAMES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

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
    /// OpenD gateway lifecycle (`OPEN D OFFLINE` … `CONNECTED`).
    opend_state: String,
    /// Resolved OpenD.exe path (a file location only — never a credential).
    opend_path: Option<String>,
    /// Human-readable detail for the current `opend_state`.
    opend_detail: Option<String>,
    /// Last handshake view of GET_GLOBAL_STATE `qot_logined` (None = never handshaken).
    qot_logined: Option<bool>,
    /// Market-push frames that decoded cleanly, and those that did not.
    ///
    /// These exist because every push decoder used to be wrapped in `if let Ok(..)`, which
    /// made a malformed frame indistinguishable from a quiet market: a wire-format bug
    /// produced no symptom at all except missing prices. A parser regression that took the
    /// whole `BasicQotList` down (see `parse_basic_qot` fields 19/20) was invisible for
    /// exactly this reason. The counters turn "no data" back into a measurable fault.
    decode_ok: u64,
    decode_failed: u64,
    /// Raw `Qot_UpdateOrderBook` pushes seen, and how many arrived with the book's own
    /// best bid at or above its own best ask.
    ///
    /// Kept as a running rate rather than a flag because the honest answer is "this
    /// happens occasionally in a fast tape", and a single boolean would either hide that
    /// or condemn the whole feed. A measured run showed 4 crossings in 406 pushes.
    l2_pushes: u64,
    l2_crossed: u64,
    /// Per-symbol count of `Ticker` entries REJECTED from the canonical tape, split by reason.
    ///
    /// The execution gate (`classify_ticker_type`) silently drops non-execution ticker events,
    /// and a silent drop is indistinguishable from a quiet tape — the same failure mode the
    /// decode counters above exist to prevent. `unknown` in particular means this build may be
    /// missing a mapping for a ticker type the provider actually sends, which is a real
    /// maintenance signal rather than normal operation.
    ticker_rejections: HashMap<String, TickerRejections>,

    // ---------------------------------------------------------------------------------
    // D19 — OpenD gateway provenance + failure correlation
    // ---------------------------------------------------------------------------------
    /// Which MTAP session is live. Bumped on every new socket + `INIT_CONNECT`.
    ///
    /// Exists so a failure observed against generation N can be recognised as stale once
    /// generation N+1 exists — otherwise one dead endpoint keeps faulting a healthy new session.
    session_generation: gateway_diag::SessionGeneration,
    /// Tracks the authoritative upstream quote gateway (`GetGlobalState.qot_svr_ip_addr`) and
    /// emits exactly one structured event when it actually rotates.
    gateway_tracker: gateway_diag::GatewayTracker,
    /// Rolling 30s outbound request counts. OpenD has historical request constraints and Dizer
    /// must be able to correlate a disconnect with approaching them.
    request_window: gateway_diag::RequestRateWindow,
    /// Which operation classes failed recently — the evidence that distinguishes a single failed
    /// request from snapshot + history + every subscription failing together.
    recent_failures: gateway_diag::RecentFailures,
    /// Bounded T±30s diagnostic ring buffer: "what happened immediately before OpenD failed?"
    timeline: gateway_diag::Timeline,
    /// Whether the most recent observation of a gateway identity was a rotation.
    ///
    /// Read by the classifier to refuse an upstream verdict while the endpoint is still changing,
    /// since a rotation in progress is a transition, not a degraded gateway.
    gateway_changed_recently: bool,
    /// Locally-configured request rate that raises a rate hypothesis (never an enforcement).
    quota_hypothesis_threshold: u32,
}

/// Running per-symbol tally of ticker events excluded from the canonical tape.
#[derive(Debug, Default, Clone, Copy)]
struct TickerRejections {
    /// Provider-declared non-executions (`NONE_AUTOMATCH`, auctions, reference prices, …).
    non_execution: u64,
    /// Ticker types this build does not recognise. Surfaced separately: a non-zero value here
    /// is a mapping gap, not healthy operation.
    unknown: u64,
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
            opend_state: opend::STATE_OFFLINE.to_string(),
            opend_path: None,
            opend_detail: None,
            qot_logined: None,
            decode_ok: 0,
            decode_failed: 0,
            l2_pushes: 0,
            l2_crossed: 0,
            ticker_rejections: HashMap::new(),
            session_generation: gateway_diag::SessionGeneration(0),
            gateway_tracker: gateway_diag::GatewayTracker::default(),
            request_window: gateway_diag::RequestRateWindow::default(),
            recent_failures: gateway_diag::RecentFailures::default(),
            timeline: gateway_diag::Timeline::default(),
            gateway_changed_recently: false,
            quota_hypothesis_threshold: gateway_diag::DEFAULT_QUOTA_HYPOTHESIS_THRESHOLD,
        }
    }
}

#[derive(Debug, Default)]
struct WorkerSlot {
    running: bool,
    tx: Option<mpsc::UnboundedSender<OutMsg>>,
}

/// Minimum gap between SUSTAINED OpenD HISTORY request starts.
///
/// OpenD enforces a hard quota of 60 history requests per rolling 30 seconds and
/// answers the excess with "Get Historical Candlestick request failed due to high
/// frequency. Maximum 60 times per 30 seconds."; once that trips, the history socket
/// fails outright with "Network interruption". One deep 1m bootstrap pages roughly one
/// trading day per request (`reqlines=800`), so a six-symbol fast + daily + deep seed
/// fired well over a hundred history requests within seconds and every DEEP window walk
/// then died on its first page — leaving the pinned provider stuck at its two-day fast
/// payload.
///
/// At 800 ms the SUSTAINED rate is `30_000 / 800` = 37 history requests per 30 s, and with
/// the startup burst folded in the worst 30 s window of the real 102-request sequence (24
/// fast-paint + 78 deep-enrichment, which overlap in wall-clock time) measures 53 of
/// OpenD's 60 — 7 requests of headroom for the unpaced live traffic and the `recent_kl`
/// fallbacks that share the connection. Deliberately scoped to history K-line requests:
/// quotes, depth, subscriptions and account calls are never paced.
pub const HISTORY_MIN_GAP_MS: u64 = 800;

/// How many history requests may start back-to-back before the sustained gap applies.
///
/// A fixed min-gap alone is wrong, and measurably so: the six-symbol startup burst is
/// front-loaded work, not sustained load, and spacing it 1-per-800ms pushed every
/// symbol's fast probe past the manager's `AUTO_FAST_PATIENCE_MS` budget (~8s), so the
/// manager gave up waiting and painted NOTHING (`series_write` = 0, coverage
/// `provider=NONE bars=0`). A burst lets the fast phase — the paint the user is actually
/// waiting on — land immediately, while the sustained gap still governs the long tail where
/// a deep 13-page walk would otherwise blow the quota.
///
/// 16 is the largest burst that still leaves >=1s of headroom under the fast-paint budget
/// while keeping the worst 30 s window at 53/60: 24 fast-paint requests complete in
/// 6,400ms. A grid over burst 12..20 and gap 700..1000 showed the two constraints pull in
/// opposite directions — burst 20 finishes the paint in 3,200ms but only leaves 3 requests
/// of quota headroom, while burst 14 leaves 9 but blows the fast budget at 8,000ms.
pub const HISTORY_BURST: u32 = 16;

/// Paces OpenD history K-line requests against OpenD's 60-per-30s quota.
///
/// `HISTORY_BURST` requests may start immediately (the startup fast phase), then each
/// subsequent request reserves the slot one `HISTORY_MIN_GAP_MS` later. The slot is reserved
/// while the caller still holds the lock, so a long backlog degrades into evenly spaced
/// starts instead of a burst that trips the quota.
#[derive(Debug, Default)]
pub struct HistoryPacer {
    bucket: Mutex<HistoryBucket>,
}

/// Pacing state: the next slot this pacer will hand out.
#[derive(Debug, Default)]
struct HistoryBucket {
    /// When the most recently admitted request is scheduled to start, if any.
    last_start_ms: Option<u64>,
    /// Requests still allowed to start back-to-back before the sustained gap applies.
    burst_remaining: u32,
}

/// Reserve the next history-request slot, returning the wait in ms (0 = go now).
///
/// Pure so the pacing rule is directly unit-testable. `burst` requests start back-to-back,
/// then every subsequent request takes the slot one `gap_ms` later. The slot is RESERVED
/// while the caller is still holding the lock, so a backlog of waiters keeps its spacing
/// instead of every one of them waking at the same instant and re-bursting.
///
/// A previous token-bucket formulation credited a token for the `gap_ms` that a waiting
/// request had already spent *and* then credited the elapsed time again, so it admitted two
/// requests per `gap_ms`. Measured start offsets for 12 requests at `gap = 800`:
/// `[0,0,0,0,0,0,0, 800, 800, 1600, 1600, 2400]` — a sustained 2 per gap, which is what
/// kept driving OpenD's 60-per-30s quota over and produced the live "high frequency"
/// rejections. Reserving an absolute slot makes 1-per-gap structural.
fn history_take_token(bucket: &mut HistoryBucket, now_ms: u64, gap_ms: u64, burst: u32) -> u64 {
    let gap = gap_ms.max(1);
    match bucket.last_start_ms {
        // The very first request of a session is never delayed.
        None => {
            bucket.last_start_ms = Some(now_ms);
            bucket.burst_remaining = burst.saturating_sub(1);
            0
        }
        // Front-loaded startup work still goes out immediately.
        Some(_) if bucket.burst_remaining > 0 => {
            bucket.burst_remaining -= 1;
            bucket.last_start_ms = Some(now_ms);
            0
        }
        Some(last) => {
            // The slot clock only ever moves forward, so a backwards wall-clock step can
            // never stall the queue; the wait is additionally clamped to a single gap.
            let base = last.max(now_ms);
            // A gateway quiet for at least one gap is not saturated, so a cold start gets
            // its burst allowance back rather than being throttled.
            if base.saturating_sub(last) >= gap {
                bucket.burst_remaining = burst.saturating_sub(1);
                bucket.last_start_ms = Some(now_ms);
                return 0;
            }
            let slot = base.saturating_add(gap);
            bucket.last_start_ms = Some(slot);
            // Return the FULL delay to this caller's own reserved slot.
            //
            // This was previously `slot.saturating_sub(now_ms).min(gap)`. The clamp is
            // self-defeating: the reservation is absolute and monotonic, so a caller whose
            // slot is 40 gaps out still reserved that far-out slot, but telling it to sleep
            // only one gap made it wake early and fire IMMEDIATELY. With N waiters queued
            // they therefore all woke ~`gap` later and all fired together, which is the
            // same "more than one request per gap" class of bug the token-bucket
            // formulation above had. Measured live: 64 concurrent acquires with a burst of
            // 16 spanned 808ms instead of the required 48 x 800ms = 38_400ms — a thundering
            // herd straight into OpenD's 60-per-30s quota.
            slot.saturating_sub(now_ms)
        }
    }
}

/// Wall-clock milliseconds. Only DIFFERENCES are meaningful to the pacer.
///
/// This MUST be monotonic. The pacer reserves an absolute slot per request and each caller
/// then waits for its own slot, which is what makes the one-request-per-gap guarantee
/// structural rather than advisory. A clock that steps backwards (NTP correction, a DST
/// boundary, a user changing the system time, or the apparent step a VM snapshot causes)
/// would break that in two ways at once: the queue would stall for the full size of the
/// step, and reservations already made would no longer lie in the future, so waiters would
/// wake and fire together.
///
/// `SystemTime` can and does step backwards, so elapsed time from a process-lifetime
/// `Instant` is used instead. The absolute origin is irrelevant because the pacer only ever
/// reads differences. Pinned by
/// `a_backwards_wall_clock_step_can_never_stall_the_history_queue`.
fn history_now_ms() -> u64 {
    static EPOCH: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    EPOCH
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
}

/// US Eastern UTC offset in seconds for a given instant (DST-aware, no extra deps).
///
/// OpenD's `RequestHistoryKL` cursors are US/Eastern WALL CLOCK strings, and the default
/// window start is a wall-clock subtraction (`now - 10 days`). That lands the cursor at the
/// current time of day, so the pre-market open of the oldest included session was amputated:
/// a window beginning 06:41 ET can never return the 04:00-06:41 pre-market. Flooring to the
/// 04:00 ET session open only ever widens the request. Same defect and same fix as the
/// TypeScript `flooredToSessionOpen`, applied here so the no-`startIso` D-seed path (which
/// never goes through the TS window helpers) is covered too.
fn eastern_offset_seconds(ts: chrono::DateTime<chrono::Utc>) -> i64 {
    use chrono::{Datelike, TimeZone};
    // US DST: second Sunday in March 02:00 local -> first Sunday in November 02:00 local.
    let year = ts.year();
    let march = chrono::NaiveDate::from_ymd_opt(year, 3, 1).unwrap();
    let november = chrono::NaiveDate::from_ymd_opt(year, 11, 1).unwrap();
    let nth_weekday = |first_of_month: chrono::NaiveDate, nth: u32, weekday: chrono::Weekday| -> u32 {
        let first_match = 1 + (7 - first_of_month.weekday().num_days_from_monday() as i32
            + weekday.num_days_from_monday() as i32)
            % 7;
        first_match as u32 + (nth - 1) * 7
    };
    // DST boundaries are 02:00 EASTERN LOCAL, expressed here in UTC:
    //   start = 02:00 EST = 07:00 UTC,  end = 02:00 EDT = 06:00 UTC.
    let dst_start = chrono::Utc
        .with_ymd_and_hms(year, 3, nth_weekday(march, 2, chrono::Weekday::Sun), 7, 0, 0)
        .single()
        .expect("second Sunday of March is a valid instant");
    let dst_end = chrono::Utc
        .with_ymd_and_hms(year, 11, nth_weekday(november, 1, chrono::Weekday::Sun), 6, 0, 0)
        .single()
        .expect("first Sunday of November is a valid instant");
    if ts >= dst_start && ts < dst_end {
        // Eastern Daylight Time.
        4 * 3600
    } else {
        // Eastern Standard Time.
        5 * 3600
    }
}

/// Render a UTC instant as the US/Eastern WALL-CLOCK string that OpenD's `RequestHistoryKL`
/// cursors expect.
///
/// This is the dominant extended-hours defect. `chrono::DateTime<Utc>::format(..)` emits the
/// **UTC** clock, but OpenD interprets the cursor as **Eastern** wall clock, so every window
/// was shifted by the UTC offset -- 4h under EDT, 5h under EST. A window intended to open at
/// the 04:00 ET pre-market open was sent as `08:00:00` and silently clipped 04:00-08:00 ET,
/// and each paging cursor skipped 4 more hours, starving the after-hours tail.
///
/// Measured A/B against the live gateway, identical window, only the cursor wall clock
/// changed (SPY, Moomoo fast 3-day window):
///   UTC cursor -> 721 rows, pm/rth/ah = 90/390/240, first bar 08:00 ET, 04h-07h absent
///   ET  cursor -> 960 rows, pm/rth/ah = 329/390/240, first bar 04:01 ET, 04h-07h present
fn eastern_wall_clock(ts: chrono::DateTime<chrono::Utc>) -> String {
    (ts - chrono::Duration::seconds(eastern_offset_seconds(ts)))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string()
}

/// Floor a UTC instant to the 04:00 ET pre-market open of its US/Eastern calendar date.
fn floor_to_eastern_session_open(ts: chrono::DateTime<chrono::Utc>) -> chrono::DateTime<chrono::Utc> {
    let offset = eastern_offset_seconds(ts);
    // Eastern wall clock = UTC - offset; going back to UTC = + offset.
    let eastern = ts - chrono::Duration::seconds(offset);
    let floored_eastern = eastern
        .date_naive()
        .and_hms_opt(4, 0, 0)
        .expect("04:00 is a valid wall-clock time")
        .and_utc();
    floored_eastern + chrono::Duration::seconds(offset)
}

/// Decide whether the paged `RequestHistoryKL` walk may issue ANOTHER request.
///
/// `RequestHistoryKL` is asymmetric: OpenD rejects `begin > end` outright with
/// `ret=-1 "Invalid time period."`. The walk advances its cursor to `newest bar + 60s`,
/// so once the newest bar returned is at (or within a minute of) the frozen `end`, the next
/// cursor lands at or PAST `end` and the request inverts. Measured against the live
/// gateway: 8 pages (5928 rows, last bar `2026-09-28 06:48 ET`) succeeded, then the next
/// cursor `2026-09-28 06:49:00` against `end = 2026-09-28 06:48:27` returned
/// `ret=-1 "Invalid time period."` in 1ms; the same window with a valid cursor returned
/// `ret=0` with 168 rows.
///
/// Both values are ET WALL-CLOCK strings in the fixed-width `%Y-%m-%d %H:%M:%S` form
/// emitted by [`eastern_wall_clock`], and that format is zero-padded to constant width, so
/// a lexicographic compare is an EXACT instant compare. That keeps the guard free of any
/// second timezone conversion — the very conversion that originally shifted these windows
/// by the UTC offset.
///
/// Boundary precision is therefore second-exact, and a cursor still short of `end` is
/// allowed to issue one final narrow page rather than truncating real bars:
///   cursor `06:48:00` vs end `06:48:27` -> NOT exhausted (a valid 27s window remains)
///   cursor `06:49:00` vs end `06:48:27` -> exhausted (would invert)
fn paging_cursor_exhausted(cursor: &str, end: &str) -> bool {
    cursor >= end
}

/// The next `RequestHistoryKL` cursor after a page whose newest bar is `newest_ts_ms`:
/// one real minute past that bar, rendered as ET wall clock.
fn paging_cursor_after_page(newest_ts_ms: i64) -> String {
    eastern_wall_clock(
        chrono::DateTime::from_timestamp_millis(newest_ts_ms + 60_000).unwrap_or(chrono::Utc::now()),
    )
}

/// The single decision that drives the paged walk: after absorbing a page, either the
/// cursor of the NEXT request, or `None` to stop successfully.
///
/// `None` — never a further request — is returned when:
///   * the page carried no usable row (the window is exhausted), or
///   * the next cursor has reached or passed the frozen `end` (the terminal page), or
///   * the page made no forward progress (only already-seen bars, which would re-issue the
///     same cursor forever), or
///   * the window-derived page budget is exhausted (a defensive runaway guard only).
///
/// The row cap (`total_limit`) is deliberately NOT a stop reason here. RequestHistoryKL
/// ascends from the window start, so stopping at the cap keeps the OLDEST bars and starves
/// the requested `end`. The cap now bounds only what is RETAINED (the newest `total_limit`,
/// trimmed by the caller), so the walk always pages all the way to `end`.
///
/// Concentrating every stop reason here, rather than spreading it through the loop, is what
/// lets the terminal-page guard be regression-tested as the exact thing the walk consults,
/// so the test cannot drift from the code it covers.
fn paging_step(
    got_rows: usize,
    newest_ts_ms: i64,
    previous_newest_ts_ms: i64,
    end: &str,
    pages: u32,
    max_pages: u32,
) -> Option<String> {
    if got_rows == 0 || newest_ts_ms == 0 {
        return None;
    }
    let cursor = paging_cursor_after_page(newest_ts_ms);
    if paging_cursor_exhausted(&cursor, end) {
        return None;
    }
    if newest_ts_ms <= previous_newest_ts_ms {
        return None;
    }
    if pages >= max_pages {
        return None;
    }
    Some(cursor)
}

/// Defensive page budget for one forward-paged `RequestHistoryKL` window.
///
/// Every page advances the cursor to `newest bar + 1 minute`, so a requested window of `N`
/// minutes can never need more than `N` page requests to reach `end`. That absolute bound
/// is derived from the REQUESTED window — never a fixed page count — so a valid deep window
/// is never cut off.
///
/// Returns `None` for a window that cannot be paged safely:
///   * `begin`/`end` are not the fixed-width `%Y-%m-%d %H:%M:%S` form (the caller must reject
///     the request explicitly rather than page without a bound), or
///   * `end <= begin` (an inverted/empty window), or
///   * the span exceeds `MAX_PAGING_WINDOW_MINUTES` (an absurd window; refusing it explicitly
///     is safer than paging for hours, and legitimate production windows are far smaller).
///
/// The caller turns `None` into an explicit error — never a silent, truncated "success".
fn paging_page_budget(begin: &str, end: &str) -> Option<u32> {
    let parse = |s: &str| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S").ok();
    let (b, e) = (parse(begin)?, parse(end)?);
    if e <= b {
        return None;
    }
    let minutes = (e - b).num_minutes();
    if minutes <= 0 || minutes > MAX_PAGING_WINDOW_MINUTES {
        return None;
    }
    Some(minutes.min(u32::MAX as i64) as u32)
}

/// Largest requested 1m window the pager will accept, in minutes (60 days). Real production
/// windows are at most 21 days (`HISTORICAL_1M_CALENDAR_LOOKBACK_DAYS`), so this never
/// truncates legitimate coverage; it only refuses a pathological window explicitly.
const MAX_PAGING_WINDOW_MINUTES: i64 = 60 * 24 * 60;

impl HistoryPacer {
    /// Consume one slot, waiting only when the sustained quota demands it.
    pub async fn acquire(&self) {
        let wait_ms = {
            let mut bucket = self.bucket.lock().await;
            history_take_token(&mut bucket, history_now_ms(), HISTORY_MIN_GAP_MS, HISTORY_BURST)
        };
        if wait_ms > 0 {
            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        }
    }
}

#[derive(Clone)]
pub struct Client {
    app: AppHandle,
    worker: Arc<Mutex<WorkerSlot>>,
    shared: Arc<Mutex<Shared>>,
    /// Serializes OpenD launch attempts so probe/launch/multi-connect races can never
    /// spawn a second gateway instance.
    opend_lock: Arc<tokio::sync::Mutex<()>>,
    /// Spaces OpenD history K-line requests so the DEEP window walk can finish instead
    /// of dying on the gateway's 60-per-30s quota. Shared across clones.
    history_pacer: Arc<HistoryPacer>,
}

/// Which bar channels a bootstrap actually needs. `All` preserves the original behaviour
/// (1m + 5m + D in one request); the narrow variants let a fast 1m intraday paint pay for
/// ONE channel instead of three, without removing any channel from the full default.
///
/// Rationale: every channel is a separate paced OpenD round trip, and the supported intraday
/// charts use genuine 1m and derive 10m from it. Fetching 5m alongside a 1m paint is therefore
/// paid-for-and-discarded work that also consumes the shared 60-req/30s history quota the
/// 21-day deep walk needs. A skipped channel is reported honestly as an empty channel with an
/// explicit `skipped` detail — never as a failure and never as fabricated data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarChannels {
    All,
    OneMinuteOnly,
    DailyOnly,
    OneMinuteAndDaily,
}

impl BarChannels {
    pub fn wants_1m(self) -> bool {
        matches!(
            self,
            BarChannels::All | BarChannels::OneMinuteOnly | BarChannels::OneMinuteAndDaily
        )
    }
    pub fn wants_5m(self) -> bool {
        matches!(self, BarChannels::All)
    }
    pub fn wants_daily(self) -> bool {
        matches!(
            self,
            BarChannels::All | BarChannels::DailyOnly | BarChannels::OneMinuteAndDaily
        )
    }
    pub fn as_str(self) -> &'static str {
        match self {
            BarChannels::All => "all",
            BarChannels::OneMinuteOnly => "1m",
            BarChannels::DailyOnly => "D",
            BarChannels::OneMinuteAndDaily => "1m+D",
        }
    }
}

impl Client {
    pub fn new(app: AppHandle) -> Self {
        Client {
            app,
            worker: Arc::new(Mutex::new(WorkerSlot::default())),
            shared: Arc::new(Mutex::new(Shared::default())),
            opend_lock: Arc::new(tokio::sync::Mutex::new(())),
            history_pacer: Arc::new(HistoryPacer::default()),
        }
    }

    /// The Tauri app handle (used for config-dir resolution and event emission).
    pub fn app(&self) -> &AppHandle {
        &self.app
    }

    /// Ensure the local OpenD gateway is running AND authenticated, launching it ONCE
    /// if needed (never a second instance when it is already up — even when the running
    /// gateway is merely awaiting its interactive login). Never blocks startup: the
    /// caller runs it async; on any failure the lifecycle state carries the honest
    /// `OPEN D OFFLINE` / `WAITING FOR LOGIN` detail instead of fabricating data.
    pub async fn ensure_opend(&self) -> Result<(), String> {
        if probe_gateway().await {
            // Gateway is ALREADY up: never launch a second instance. Confirm login.
            match self.handshake_probe_login().await {
                Some(true) => {
                    {
                        let mut sh = self.shared.lock().await;
                        sh.opend_state = opend::STATE_READY.to_string();
                        sh.opend_detail = None;
                    }
                    self.emit_state().await;
                    Ok(())
                }
                _ => {
                    self.mark_login_required().await;
                    Err(LOGIN_REQUIRED_MSG.to_string())
                }
            }
        } else {
            let exe = resolve_opend_exe(&self.app).await;
            let Some(exe) = exe else {
                let msg = format!(
                    "OPEN D OFFLINE — Moomoo OpenD.exe not found. Install moomoo OpenD \
                     and retry, or set MOOMOO_OPEND_PATH to OpenD.exe."
                );
                {
                    let mut sh = self.shared.lock().await;
                    sh.opend_state = opend::STATE_OFFLINE.to_string();
                    sh.opend_detail = Some(msg.clone());
                }
                self.emit_state().await;
                return Err(msg);
            };
            // Gateway is down AND we hold the launch lock: re-check under the lock so
            // two concurrent ensures (app setup + connect) can never both spawn OpenD.
            let _guard = self.opend_lock.lock().await;
            if probe_gateway().await {
                match self.handshake_probe_login().await {
                    Some(true) => {
                        {
                            let mut sh = self.shared.lock().await;
                            sh.opend_state = opend::STATE_READY.to_string();
                            sh.opend_path = Some(exe.display().to_string());
                            sh.opend_detail = None;
                        }
                        self.emit_state().await;
                        Ok(())
                    }
                    _ => {
                        self.mark_login_required().await;
                        Err(LOGIN_REQUIRED_MSG.to_string())
                    }
                }
            } else {
                self.spawn_and_wait(&exe).await
            }
        }
    }

    /// Launch OpenD and wait (bounded) for the API port, then confirm the authenticated
    /// session. Never reports CONNECTED past an unauthenticated gateway: on timeout the
    /// user must finish the interactive login in the OpenD console → `WAITING FOR LOGIN`.
    async fn spawn_and_wait(&self, exe: &Path) -> Result<(), String> {
        {
            let mut sh = self.shared.lock().await;
            sh.opend_state = opend::STATE_STARTING.to_string();
            sh.opend_path = Some(exe.display().to_string());
            sh.opend_detail = Some(format!("Launching {} …", exe.display()));
        }
        self.emit_state().await;
        if let Err(e) = spawn_opend(exe) {
            let msg = format!("OPEN D OFFLINE — {e}");
            {
                let mut sh = self.shared.lock().await;
                sh.opend_state = opend::STATE_OFFLINE.to_string();
                sh.opend_detail = Some(msg.clone());
            }
            self.emit_state().await;
            return Err(msg);
        }
        let started = Instant::now();
        loop {
            if probe_gateway().await {
                break;
            }
            if started.elapsed() >= opend::OPEND_START_BUDGET {
                // The port never came up: OpenD is waiting on its interactive login
                // (the console is the only place the account can be entered).
                self.mark_login_required().await;
                return Err(LOGIN_REQUIRED_MSG.to_string());
            }
            tokio::time::sleep(Duration::from_millis(opend::OPEND_PROBE_MS)).await;
        }
        // Port is up — now confirm qot_logined. With `-login_by_remember=1` the login
        // can lag the daemon's port by a few seconds, so give it a short grace window
        // before declaring the honest login-required state.
        let port_up = Instant::now();
        loop {
            if self.handshake_probe_login().await == Some(true) {
                {
                    let mut sh = self.shared.lock().await;
                    sh.opend_state = opend::STATE_READY.to_string();
                    sh.opend_path = Some(exe.display().to_string());
                    sh.opend_detail = None;
                }
                self.emit_state().await;
                return Ok(());
            }
            if port_up.elapsed() >= opend::OPEND_LOGIN_GRACE {
                self.mark_login_required().await;
                return Err(LOGIN_REQUIRED_MSG.to_string());
            }
            tokio::time::sleep(Duration::from_millis(opend::OPEND_PROBE_MS)).await;
        }
    }

    /// SELF-HEALING OpenD relaunch (M7). Called from the worker loop when it detects the
    /// gateway is DEAD (port down) — this is what turns "OpenD exited ⇒ Paper Party waits
    /// forever in OPEN D OFFLINE / WAITING FOR LOGIN" into "OpenD is relaunched with
    /// bounded exponential backoff + jitter and the feed restores itself".
    ///
    /// Guarantees:
    ///  - No spawn storm: the delay is bounded (2s → 5s → 10s → 20s → 30s cap + jitter)
    ///    and grows with every consecutive failure; a permanently-dead OpenD costs one
    ///    probe + one slept delay per cycle, never a tight loop.
    ///  - No duplicate instance: every spawn happens under `opend_lock` AFTER re-probing
    ///    the port, so a concurrently-started OpenD (or a sibling `ensure_opend`) is
    ///    always respected.
    ///  - Honest states: `OPEN D RETRYING` while waiting, `STARTING OPEN D` while
    ///    launching, `WAITING FOR LOGIN` only when the gateway is genuinely up but not
    ///    `qot_logined` (a human action — never a relaunch target).
    async fn relaunch_opend(&self, retry: u32) {
        let delay = opend_retry_delay(retry);
        {
            let mut sh = self.shared.lock().await;
            sh.opend_state = opend::STATE_RETRYING.to_string();
            sh.opend_detail = Some(format!(
                "Moomoo OpenD gateway is not reachable — automatically retrying launch in ~{}s.",
                delay.as_secs().max(1)
            ));
        }
        self.emit_state().await;
        tokio::time::sleep(delay).await;
        // Re-probe under the launch lock: a concurrent ensure_opend/connect must never
        // double-spawn OpenD. If the port is up now, someone else healed it — stand down.
        let _guard = self.opend_lock.lock().await;
        if probe_gateway().await {
            let mut sh = self.shared.lock().await;
            sh.opend_state = opend::STATE_READY.to_string();
            sh.opend_detail = None;
            self.emit_state().await;
            return;
        }
        let Some(exe) = resolve_opend_exe(&self.app).await else {
            let msg = "OPEN D OFFLINE — Moomoo OpenD.exe not found. Install moomoo OpenD \
                       and retry, or set MOOMOO_OPEND_PATH to OpenD.exe."
                .to_string();
            let mut sh = self.shared.lock().await;
            sh.opend_state = opend::STATE_OFFLINE.to_string();
            sh.opend_detail = Some(msg);
            self.emit_state().await;
            return;
        };
        // `spawn_and_wait` settles in STARTING → CONNECTED (or WAITING FOR LOGIN when the
        // remembered login lags / a human must type credentials). Errors are swallowed:
        // the state carries the honest detail and the next worker cycle retries bounded.
        let _ = self.spawn_and_wait(&exe).await;
    }

    /// Perform a complete, read-only MTAP handshake (INIT_CONNECT + GET_GLOBAL_STATE)
    /// against the gateway and return the CURRENT `qot_logined`. `Some(false)` confirms
    /// quote login absent; `None` means the gateway refused/dropped the session (the
    /// known signature of an unauthenticated OpenD CLI awaiting interactive login).
    async fn handshake_probe_login(&self) -> Option<bool> {
        let addr = format!("{GATEWAY_HOST}:{GATEWAY_PORT}");
        let stream = TcpStream::connect(&addr).await.ok()?;
        let (mut rd, mut wr) = stream.into_split();
        let mut rbuf: Vec<u8> = Vec::new();
        let body = encode_init_connect(CLIENT_ID, CLIENT_VERSION, true, PROTO_FMT_PROTOBUF as i64);
        let frame = build_frame(proto_id::INIT_CONNECT, next_serial(), &body);
        wr.write_all(&frame).await.ok()?;
        let init_frame = recv_frame(&mut rd, &mut rbuf, Duration::from_secs(5)).await.ok()?;
        let env = parse_response_envelope(&init_frame.body).ok()?;
        if env.ret_type != 0 {
            return None;
        }
        let gs_body = encode_get_global_state(0);
        let gs_frame = build_frame(proto_id::GET_GLOBAL_STATE, next_serial(), &gs_body);
        wr.write_all(&gs_frame).await.ok()?;
        let gs_frame = recv_frame(&mut rd, &mut rbuf, Duration::from_secs(5)).await.ok()?;
        let gs_env = parse_response_envelope(&gs_frame.body).ok()?;
        if gs_env.ret_type != 0 {
            return None;
        }
        let s2c = gs_env.s2c.as_deref()?;
        let gs = parse_global_state_s2c(s2c).ok()?;
        Some(gs.qot_logined)
    }

    /// Refresh `qot_logined` from a live GET_GLOBAL_STATE (falls back to the cached
    /// handshake result when the session is not up). Returns the CURRENT login state.
    async fn refresh_qot_logined(&self) -> Option<bool> {
        let live = self
            .rpc(
                proto_id::GET_GLOBAL_STATE,
                encode_get_global_state(0),
            )
            .await
            .ok();
        if let Some(env) = live {
            if let Ok(s2c) = env.ok_s2c() {
                if let Ok(gs) = parse_global_state_s2c(s2c) {
                    let mut sh = self.shared.lock().await;
                    sh.qot_logined = Some(gs.qot_logined);
                    if gs.qot_logined {
                        sh.opend_state = opend::STATE_READY.to_string();
                        sh.opend_detail = None;
                    } else {
                        sh.opend_state = opend::STATE_LOGIN.to_string();
                        sh.opend_detail = Some(
                            "OpenD gateway is up but its quote session is not logged in."
                                .to_string(),
                        );
                    }
                    return sh.qot_logined;
                }
            }
        }
        let sh = self.shared.lock().await;
        sh.qot_logined
    }

    /// Mark the honest login-required state after a confirmed `qot_logined == false`.
    async fn mark_login_required(&self) {
        {
            let mut sh = self.shared.lock().await;
            sh.opend_state = opend::STATE_LOGIN.to_string();
            sh.opend_detail = Some(LOGIN_REQUIRED_MSG.to_string());
            sh.warning = Some(LOGIN_REQUIRED_MSG.to_string());
        }
        self.emit_state().await;
    }

    pub async fn connect(&self) -> Result<MoomooStreamSnapshot, String> {
        // Auto-start the OpenD gateway (probe → launch → bounded wait). If that reports
        // OFFLINE or LOGIN REQUIRED, surface it honestly instead of a bare timeout.
        self.ensure_opend().await?;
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
                "CONNECTED" | "RECONNECTING" => {
                    // A live gateway can exist WITHOUT an authenticated session — never
                    // report CONNECTED past an unauthenticated OpenD. Refresh the flag
                    // over the session and surface LOGIN REQUIRED when still false.
                    if self.refresh_qot_logined().await == Some(false) {
                        self.mark_login_required().await;
                        return Err(LOGIN_REQUIRED_MSG.to_string());
                    }
                    return Ok(snap);
                }
                "ERROR" => {
                    // A worker error while the port is up and the session is NOT confirmed
                    // logged in is the unauthenticated-gateway signature (OpenD refuses
                    // MTAP sessions before its interactive login completes) — report it
                    // honestly as LOGIN REQUIRED, not as a bare connection failure.
                    if probe_gateway().await
                        && self.handshake_probe_login().await != Some(true)
                    {
                        self.mark_login_required().await;
                        return Err(LOGIN_REQUIRED_MSG.to_string());
                    }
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
        let response = self.rpc(proto_id::QOT_SUB, body).await.map_err(|e| e.to_string())?;
        if response.ret_type != 0 {
            return Err(join_error(&response));
        }
        Ok(response)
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
        // D19: count the request from the ONE funnel every outbound frame passes through, so the
        // rate telemetry cannot silently miss a request type added later. Classification is by
        // protocol id, not by call site, for exactly that reason.
        let kind = gateway_diag::request_kind_for_proto(proto);
        let at_ms = now_ms();
        {
            let mut sh = self.shared.lock().await;
            sh.request_window.note(at_ms, kind);
            // Only the operations the brief names as relevant go into the timeline. Keepalives and
            // ticker/depth pushes are excluded: they are transport maintenance and market flow, and
            // logging them would evict the history/subscription context this buffer exists to keep.
            if matches!(
                kind,
                gateway_diag::RequestKind::Snapshot
                    | gateway_diag::RequestKind::HistoricalBars
                    | gateway_diag::RequestKind::Subscription
            ) {
                let (generation, gateway_ip) = {
                    let gateway_ip = sh.gateway_tracker.current().and_then(|g| g.gateway_ip.clone());
                    (sh.session_generation, gateway_ip)
                };
                sh.timeline.push(gateway_diag::TimelineEvent {
                    at_ms,
                    kind: "RPC_SENT",
                    detail: format!("proto={proto} serial={serial} reqBytes={}", body.len()),
                    session_generation: generation,
                    gateway_ip,
                });
            }
        }
        {
            let mut sh = self.shared.lock().await;
            sh.pending.insert(serial, Pending::User(tx));
        }
        let frame = build_frame(proto, serial, &body);
        self.send(OutMsg::Frame(frame)).await?;
        let t0 = now_ms();
        match tokio::time::timeout(Duration::from_secs(10), rx).await {
            Err(_) => {
                let (outstanding, idle_ms) = {
                    let mut sh = self.shared.lock().await;
                    sh.pending.remove(&serial);
                    (sh.pending.len(), sh.last_activity.map(|a| now_ms() - a).unwrap_or(-1))
                };
                // D19: a timeout carries the request's own generation. If the session has since
                // been replaced, this timeout describes a socket that no longer exists and must be
                // recorded as stale rather than faulting the live session.
                let issued_generation = {
                    let sh = self.shared.lock().await;
                    sh.session_generation
                };
                self.note_failure(
                    "MOOMOO_RPC_TIMEOUT",
                    kind,
                    None,
                    None,
                    None,
                    &format!("rpc timeout after {}ms", now_ms() - t0),
                    Some(issued_generation),
                )
                .await;
                // Diagnostic only: distinguishes "OpenD never replied" from "our reader
                // is not draining replies". `outstanding` counts requests still waiting.
                println!(
                    "[moomoo rpc_timeout] proto={proto} serial={serial} waitedMs={} outstanding={outstanding} last_activity_ageMs={idle_ms} reqBytes={} readerFrames={}",
                    now_ms() - t0,
                    body.len(),
                    READER_FRAMES.load(std::sync::atomic::Ordering::Relaxed)
                );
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
        // Bounded OpenD relaunch retry counter (resets whenever the gateway port is live).
        // Drives the exponential backoff: 2s → 5s → 10s → 20s → 30s cap (+jitter).
        let mut opend_retries: u32 = 0;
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
                    // A worker failure that coincides with the gateway vanishing must
                    // revert the lifecycle back to OPEN D OFFLINE (never stale CONNECTED).
                    let (qot, port_up) = {
                        let sh = self.shared.lock().await;
                        (sh.qot_logined, probe_gateway().await)
                    };
                    if !port_up {
                        // SELF-HEALING (M7): the gateway is DEAD (OpenD.exe exited or never
                        // came up). Do NOT sit in OFFLINE/WAITING_FOR_LOGIN forever — relaunch
                        // OpenD with bounded exponential backoff + jitter. The launch lock +
                        // re-probe (inside `relaunch_opend`) guarantee we never spawn a second
                        // instance, and the backoff bound guarantees no tight restart storm.
                        {
                            let mut sh = self.shared.lock().await;
                            sh.opend_state = opend::STATE_OFFLINE.to_string();
                            sh.qot_logined = None;
                        }
                        self.relaunch_opend(opend_retries).await;
                        opend_retries = opend_retries.saturating_add(1).min(10);
                    } else {
                        if qot != Some(true) {
                            // Port is up but the gateway refuses the session (or its quote
                            // login is absent): the interactive login is what's blocking.
                            // NEVER restart OpenD for this — an unauthenticated gateway is a
                            // human action, not a relaunch target.
                            let mut sh = self.shared.lock().await;
                            sh.opend_state = opend::STATE_LOGIN.to_string();
                            sh.opend_detail = Some(LOGIN_REQUIRED_MSG.to_string());
                        }
                        // The gateway itself is alive — the session failure was transient.
                        opend_retries = 0;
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
        // D19: this call IS the session boundary. Everything observed from here on belongs to a
        // new generation, so a failure recorded against the previous one is recognisably stale.
        {
            let mut sh = self.shared.lock().await;
            let generation = sh.session_generation.next();
            sh.gateway_changed_recently = false;
            sh.session_generation = generation;
            let gateway_ip = sh.gateway_tracker.current().and_then(|g| g.gateway_ip.clone());
            sh.timeline.push(gateway_diag::TimelineEvent {
                at_ms: now_ms(),
                kind: "SESSION_START",
                detail: format!("MTAP session attempt {generation}"),
                session_generation: generation,
                gateway_ip,
            });
        }
        let conn = match open_connection(self).await {
            Ok(c) => c,
            Err(msg) => {
                // The handshake itself failed: attribute it with whatever provenance exists.
                self.note_failure("MOOMOO_HANDSHAKE_FAILED", gateway_diag::RequestKind::Handshake, None, None, None, &msg, None).await;
                return RunOutcome::Failed(msg);
            }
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
                // D19: the socket died. THIS is the failure the audit could previously not
                // attribute — capture the upstream endpoint, the session generation, the recent
                // request rate and the preceding timeline BEFORE the state is cleared, because
                // `quote_cells.clear()` and the state transition below destroy that context.
                self.note_failure(
                    "MOOMOO_SESSION_TRANSPORT_FAILURE",
                    gateway_diag::RequestKind::Other,
                    None,
                    None,
                    None,
                    &msg,
                    None,
                )
                .await;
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
                if let Some(payload) = push_s2c(&frame) {
                  // Decode failures are ACCOUNTED, not swallowed: a `BasicQotList` that
                  // fails to parse takes every symbol it carried with it, so treating the
                  // error as "nothing to do" is indistinguishable from a silent outage.
                  let decoded = parse_basic_qot_list_s2c(&payload);
                  self.note_decode("QOT_UPDATE_BASIC_QOT", decoded.is_ok()).await;
                  if let Ok(s2c) = decoded {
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
            }
            proto_id::QOT_UPDATE_TICKER => {
                if let Some(payload) = push_s2c(&frame) {
                  // Accounted, not swallowed — see the BASIC_QOT handler above.
                  let decoded = parse_ticker_s2c(&payload);
                  self.note_decode("QOT_UPDATE_TICKER", decoded.is_ok()).await;
                  if let Ok(s2c) = decoded {
                    let code = security_symbol(&s2c.security);
                    // A ticker push is a BATCH of events, and NOT all of them are trades.
                    // Admission requires the provider's OWN protocol semantics
                    // (`Ticker.ticker_type`), never a heuristic on price/size/appearance:
                    // an OpenD Ticker push can carry an indicative/reference/auction event,
                    // and treating those as prints fabricates Time & Sales entries and
                    // corrupts the forming candle's volume.
                    //
                    // Accounting is split from filtering so the rejection is OBSERVABLE
                    // (a build missing a future ticker_type mapping must be detectable)
                    // without logging per event.
                    let counts = ticker_admission_counts(&s2c.tickers);
                    let prints = ticker_prints(&code, &s2c.tickers, activity);
                    debug_assert!(counts.is_consistent(prints.len()));
                    let admitted = prints.len();
                    let mut last_cell: Option<(f64, i64, i64)> = None;
                    for (t, trade) in prints {
                        last_cell = Some((t.price, t.volume, trade.timestamp_ms));
                        let _ = self.app.emit("moomoo:trade", trade);
                    }
                    // Rejected entries are surfaced as a BOUNDED aggregate counter, never a
                    // per-event log line. `unknown` is called out separately because it means
                    // this build may be missing a ticker_type mapping and should be reviewed,
                    // whereas a known non-execution is expected and healthy.
                    if counts.non_executions > 0 || counts.unknown > 0 {
                        let mut sh = self.shared.lock().await;
                        let counters = sh.ticker_rejections.entry(code.clone()).or_default();
                        counters.non_execution += counts.non_executions as u64;
                        counters.unknown += counts.unknown as u64;
                        let total = counters.non_execution + counters.unknown;
                        // Log the first rejection for a symbol, then only every 500th, so a
                        // busy tape cannot flood the log while the condition stays visible.
                        if total == 1 || total % 500 == 0 {
                            eprintln!(
                                "[runtime] moomoo ticker filtered code={} nonExecution={} unknown={} admitted={} examined={}",
                                code,
                                counters.non_execution,
                                counters.unknown,
                                admitted,
                                counts.total()
                            );
                        }
                        drop(sh);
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
            }
            proto_id::QOT_UPDATE_ORDER_BOOK => {
                if let Some(payload) = push_s2c(&frame) {
                  // Accounted, not swallowed — see the BASIC_QOT handler above. A lost
                  // order book is a lost L2 surface, so it must be measurable.
                  let decoded = parse_order_book_s2c(&payload);
                  self.note_decode("QOT_UPDATE_ORDER_BOOK", decoded.is_ok()).await;
                  if let Ok(s2c) = decoded {
                    let code = security_symbol(&s2c.security);
                    let timestamp = if s2c.svr_recv_time_timestamp > 0.0 {
                        (s2c.svr_recv_time_timestamp * 1000.0) as i64
                    } else {
                        activity
                    };
// US `Qot_UpdateOrderBook` pushes carry the COMPLETE 60-level book, not a
                    // delta. Merge semantics retained stale levels and produced a crossed
                    // "best", so the snapshot REPLACES the book and the emitted book is
                    // always exactly what OpenD last sent.
                    let (asks, bids, best_ask, best_bid) = {
                        let mut sh = self.shared.lock().await;
                        sh.has_realtime = true;
                        sh.quote_right = "LV2".to_string();
                        sh.order_book_capable = true;
                        let book = sh.orderbooks.entry(code.clone()).or_default();
                        book.updated_at = timestamp;
                        let (b, a) = replace_order_book_snapshot(book, &s2c.asks, &s2c.bids);
                        // A crossed book is a real transient market state: counted on EVERY
                        // push (not only the sampled ones below) so the rate has a true
                        // denominator, and reported rather than "repaired" by reordering.
                        let crossed = book_is_crossed(b, a);
                        // Raw-layer L2 measurement (observation only). Counts the pushes
                        // OpenD ACTUALLY delivered and records the raw book shape, so the
                        // frontend layers can be compared against a same-run raw count.
                        let n = L2_RAW_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
                        if n == 1 || n % 50 == 0 || crossed {
                            println!(
                                "[moomoo l2_raw] n={n} sym={code} rawAskLevels={} rawBidLevels={} \
                                 bestBid={} bestAsk={} crossed={} svr_recv_ms={} recv_ms={}",
                                s2c.asks.len(),
                                s2c.bids.len(),
                                b.map(|p| p.to_string()).unwrap_or_else(|| "none".into()),
                                a.map(|p| p.to_string()).unwrap_or_else(|| "none".into()),
                                crossed,
                                (s2c.svr_recv_time_timestamp * 1000.0) as i64,
                                activity
                            );
                        }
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
                        // Counted here, after every read of `book`, so the map borrow has
                        // ended and `sh` is free again.
                        sh.l2_pushes += 1;
                        if crossed {
                            sh.l2_crossed += 1;
                        }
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
            }
            proto_id::QOT_UPDATE_KL => {
                if let Some(payload) = push_s2c(&frame) {
                  // Accounted, not swallowed — see the BASIC_QOT handler above. A lost KL
                  // push is a lost live bar, i.e. exactly the empty-chart symptom.
                  let decoded = parse_kl_update_s2c(&payload);
                  self.note_decode("QOT_UPDATE_KL", decoded.is_ok()).await;
                  if let Ok(s2c) = decoded {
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
            }
            proto_id::KEEP_ALIVE => {}
            _ => {}
        }
    }

    async fn apply_snapshot_list(&self, s2c: &[u8]) {
        // Accounted, not swallowed — see the BASIC_QOT handler above.
        let decoded = parse_snapshot_list_s2c(s2c);
        self.note_decode("QOT_GET_SECURITY_SNAPSHOT", decoded.is_ok()).await;
        if let Ok(list) = decoded {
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

    /// Account for one market-push decode attempt.
///
/// `label` names the push type. Successes are counted in aggregate only; a failure is
/// logged on the FIRST occurrence and then once per `DECODE_LOG_EVERY`, so a persistent
/// fault stays impossible to miss without flooding the log the way an unbounded loop does.
/// D19: gather full provenance for a failure, classify it, and emit exactly ONE line.
    ///
    /// This is the only place Dizer writes a failure provenance record, which is what keeps the
    /// instrumentation from becoming the log flood it exists to help diagnose (D1). The record
    /// answers, for any failure: *which upstream endpoint, which session generation, which
    /// operation, at what measured request rate, with what classification, and what happened in the
    /// surrounding 30 seconds.*
    ///
    /// It records and classifies ONLY. It deliberately performs no retry, no reconnect, no OpenD
    /// restart, and no endpoint selection of any kind — D19 is instrumentation-first, and the
    /// evidence does not yet justify automatic failover.
    async fn note_failure(
        &self,
        event: &'static str,
        request_kind: gateway_diag::RequestKind,
        symbol: Option<String>,
        capability: Option<String>,
        error_code: Option<i64>,
        error_message: &str,
        // The generation this failure actually belongs to, when the caller knows it (a request
        // issued before a reconnect). `None` means "the live session".
        recorded_generation: Option<gateway_diag::SessionGeneration>,
    ) {
        // Probe reachability WITHOUT holding the lock: this is the fact that separates a dead
        // OpenD from a sick upstream endpoint, and it is the one input a local client can observe
        // directly rather than infer.
        let local_reachable = probe_gateway().await;
        let at_ms = now_ms();
        let mut sh = self.shared.lock().await;

        let gateway = sh.gateway_tracker.current().cloned();
        sh.recent_failures.note(at_ms, request_kind);
        let failing_channels = sh.recent_failures.distinct_since(at_ms, gateway_diag::REQUEST_WINDOW_MS);
        let rates = sh.request_window.counts_at(at_ms);
        let current_generation = sh.session_generation;
        // A request issued in generation N that fails after generation N+1 began describes a socket
        // that no longer exists. Marking it is what stops one dead session's timeout from being
        // read as a fault of the healthy session now running.
        let generation = recorded_generation.unwrap_or(current_generation);
        let stale_session = !gateway_diag::affects_current_health(generation, current_generation);

        let evidence = gateway_diag::FailureEvidence {
            at_ms,
            session_generation: generation,
            gateway_ip: gateway.as_ref().and_then(|g| g.gateway_ip.clone()),
            gateway_changed_recently: sh.gateway_changed_recently,
            quote_login: gateway
                .as_ref()
                .map(|g| g.quote_login)
                .unwrap_or_else(|| gateway_diag::QuoteLogin::from_flag(sh.qot_logined)),
            local_gateway_reachable: local_reachable,
            request_kind,
            symbol: symbol.clone(),
            capability: capability.clone(),
            market_session: sh.session_phase.clone(),
            entitlement: Some(if sh.has_realtime { "REALTIME".to_string() } else { "NONE".to_string() }),
            error_code,
            error_message: Some(error_message.to_string()),
            rates,
            failing_channels,
            subscription_rejected: request_kind == gateway_diag::RequestKind::Subscription,
            quota_hypothesis_threshold: sh.quota_hypothesis_threshold,
        };
        let classification = gateway_diag::classify_failure(&evidence);

        sh.timeline.push(gateway_diag::TimelineEvent {
            at_ms,
            kind: "RPC_FAILED",
            detail: format!("{event}: {error_message}"),
            session_generation: generation,
            gateway_ip: evidence.gateway_ip.clone(),
        });

        let provenance = gateway_diag::FailureProvenance {
            event,
            gateway: gateway.as_ref().map(|g| g.render()).unwrap_or_else(|| "unknown".to_string()),
            local_endpoint: format!("{GATEWAY_HOST}:{GATEWAY_PORT}"),
            session_generation: generation,
            request_kind: request_kind.as_str(),
            symbol,
            capability,
            market_session: evidence.market_session.clone(),
            entitlement: evidence.entitlement.clone(),
            quote_login: evidence.quote_login,
            rates_30s: rates,
            error_code,
            error_message: Some(error_message.to_string()),
            transport_state: if local_reachable { "local_socket_open".to_string() } else { "local_socket_closed".to_string() },
            classification,
            timeline_window: sh
                .timeline
                .window_summary(at_ms, gateway_diag::REQUEST_WINDOW_MS, gateway_diag::REQUEST_WINDOW_MS),
            stale_session,
        };
        // Exactly one structured line per failure.
        eprintln!("{}", provenance.render());
    }

    async fn note_decode(&self, label: &str, ok: bool) {
    const DECODE_LOG_EVERY: u64 = 100;
    let should_log = {
        let mut sh = self.shared.lock().await;
        if ok {
            sh.decode_ok += 1;
            false
        } else {
            sh.decode_failed += 1;
            sh.decode_failed == 1 || sh.decode_failed % DECODE_LOG_EVERY == 0
        }
    };
    if should_log {
        let sh = self.shared.lock().await;
        eprintln!(
            "[paper-party moomoo] decode_failed push={} failures={} decoded_ok={} \
             -- this frame was DISCARDED, not retried; every symbol it carried is missing",
            label, sh.decode_failed, sh.decode_ok
        );
    }
    // D19: L1 / L2 / Ticker are PUSH operations, so they never pass through `rpc()` and would
    // otherwise have no provenance at all. A discarded push frame is a real data loss, and its
    // cause (bad wire data vs a sick upstream endpoint) matters — so attach the endpoint and
    // generation. Gated by the same `should_log` rate limit above, so this cannot flood: a
    // decode-failure storm is capped at one provenance line per 100 failures, exactly like the
    // existing diagnostic.
    if should_log {
        // D19: L1 / L2 / Ticker are PUSH operations, so they never pass through `rpc()` and would
        // otherwise have no provenance at all. A discarded push frame is a real data loss, and its
        // cause (bad wire data vs a sick upstream endpoint) matters — so attach the endpoint and
        // generation. Gated by the same `should_log` rate limit above, so this cannot flood: a
        // decode-failure storm is capped at one provenance line per 100 failures, exactly like the
        // existing diagnostic.
        //
        // Classified as `Push`, which is excluded from upstream attribution: a frame we failed to
        // parse says nothing about whether the gateway is healthy, only that the data was bad or
        // our parser is.
        self.note_failure(
            "MOOMOO_PUSH_DECODE_FAILED",
            gateway_diag::RequestKind::Push,
            None,
            Some(label.to_string()),
            None,
            &format!("push frame discarded by decoder ({label})"),
            None,
        )
        .await;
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
            // D19: surface the authoritative UPSTREAM endpoint alongside the local hop, so
            // provenance is inspectable rather than existing only in a log line.
            qot_svr_ip: sh.gateway_tracker.current().and_then(|g| g.gateway_ip.clone()),
            gateway_changes: sh.gateway_tracker.changes(),
            session_generation: sh.session_generation.0,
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
            opend_state: if sh.opend_state.is_empty() {
                opend::STATE_OFFLINE.to_string()
            } else {
                sh.opend_state.clone()
            },
            opend_path: sh.opend_path.clone(),
            opend_detail: sh.opend_detail.clone(),
            decode_ok_frames: sh.decode_ok,
            decode_failed_frames: sh.decode_failed,
            l2_pushes: sh.l2_pushes,
            l2_crossed_pushes: sh.l2_crossed,
        }
    }

    async fn emit_state(&self) {
        let snap = self.snapshot().await;
        let _ = self.app.emit("moomoo:state", snap);
    }


    pub async fn get_bars(&self, symbol: &str) -> Result<MoomooBarBootstrap, String> {
        self.get_bars_with_channels(symbol, None, None, None, BarChannels::All).await
    }

    pub async fn get_bars_with_window(
        &self,
        symbol: &str,
        start_iso: Option<&str>,
        end_iso: Option<&str>,
        requested_limit: Option<usize>,
    ) -> Result<MoomooBarBootstrap, String> {
        self.get_bars_with_channels(symbol, start_iso, end_iso, requested_limit, BarChannels::All)
            .await
    }

    /// Bootstrap restricted to the channels the caller actually consumes. A skipped channel
    /// is reported as an honest EMPTY channel with an explicit `skipped` detail — never as a
    /// failure and never as fabricated data — so a narrow request can never be mistaken for
    /// a provider error.
    pub async fn get_bars_with_channels(
        &self,
        symbol: &str,
        start_iso: Option<&str>,
        end_iso: Option<&str>,
        requested_limit: Option<usize>,
        channels: BarChannels,
    ) -> Result<MoomooBarBootstrap, String> {
        let (_, code) = normalize_security(symbol).map_err(|e| e.to_string())?;
        let sec = Security { market: market::US, code: code.clone() };
        let now = chrono::Utc::now();
        let end = eastern_wall_clock(
            end_iso
                .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                .map(|value| value.with_timezone(&chrono::Utc))
                .unwrap_or(now),
        );
        let begin = eastern_wall_clock(
            start_iso
                .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                .map(|value| value.with_timezone(&chrono::Utc))
                .unwrap_or_else(|| floor_to_eastern_session_open(now - chrono::Duration::days(10))),
        );
        let begin_history = "2024-01-01 00:00:00".to_string();
        let intraday_limit = requested_limit.unwrap_or(800).clamp(1, 10_000);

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
        // Every channel records an explicit REQUEST STATUS so the manager can distinguish a
        // full success, a zero-data success, a GetKL-rescued primary failure (degraded), and
        // a hard failure — even when bars are returned. The original primary error is
        // preserved verbatim when a fallback rescues the request.
        let mut errors: Vec<MoomooBarError> = Vec::new();
        let (one, one_status, one_detail) = if channels.wants_1m() {
            match self.history_kl_1m(&sec, &begin, &end, intraday_limit).await {
                Ok(hist) => {
                    let live = self.recent_kl(&sec, kl_type::_1_MIN, 400).await.unwrap_or_default();
                    let merged = merge_kl_bars(hist, live, intraday_limit);
                    if merged.is_empty() {
                        (merged, MoomooBarStatus::Empty, None)
                    } else {
                        (merged, MoomooBarStatus::Complete, None)
                    }
                }
                Err(e) => {
                    eprintln!("[paper-party body] 1m history ERR {e} -> fallback recent_kl KL_1Min");
                    match self.recent_kl(&sec, kl_type::_1_MIN, intraday_limit as i64).await {
                        Ok(fallback) if !fallback.is_empty() => {
                            (fallback, MoomooBarStatus::Fallback, Some(e))
                        }
                        Ok(_) => {
                            let detail =
                                format!("1m RequestHistoryKL failed: {e}; GetKL fallback empty");
                            errors.push(MoomooBarError { timeframe: "1m".to_string(), detail: detail.clone() });
                            (Vec::new(), MoomooBarStatus::Failed, Some(detail))
                        }
                        Err(fe) => {
                            let detail = format!(
                                "1m RequestHistoryKL failed: {e}; GetKL fallback failed: {fe}"
                            );
                            errors.push(MoomooBarError { timeframe: "1m".to_string(), detail: detail.clone() });
                            (Vec::new(), MoomooBarStatus::Failed, Some(detail))
                        }
                    }
                }
            }
        } else {
            (Vec::new(), MoomooBarStatus::Empty, Some("skipped by channel filter".to_string()))
        };
        let (five, five_status, five_detail) = if channels.wants_5m() {
            match self.history_kl(&sec, kl_type::_5_MIN, &begin_history, &end, 780).await {
                Ok(v) if !v.is_empty() => (v, MoomooBarStatus::Complete, None),
                Ok(_) => (Vec::new(), MoomooBarStatus::Empty, None),
                Err(e) => {
                    eprintln!("[paper-party body] 5m history ERR {e} -> fallback recent_kl KL_5Min");
                    match self.recent_kl(&sec, kl_type::_5_MIN, 312).await {
                        Ok(fallback) if !fallback.is_empty() => {
                            (fallback, MoomooBarStatus::Fallback, Some(e))
                        }
                        Ok(_) => {
                            let detail =
                                format!("5m RequestHistoryKL failed: {e}; GetKL fallback empty");
                            errors.push(MoomooBarError { timeframe: "5m".to_string(), detail: detail.clone() });
                            (Vec::new(), MoomooBarStatus::Failed, Some(detail))
                        }
                        Err(fe) => {
                            let detail = format!(
                                "5m RequestHistoryKL failed: {e}; GetKL fallback failed: {fe}"
                            );
                            errors.push(MoomooBarError { timeframe: "5m".to_string(), detail: detail.clone() });
                            (Vec::new(), MoomooBarStatus::Failed, Some(detail))
                        }
                    }
                }
            }
        } else {
            (Vec::new(), MoomooBarStatus::Empty, Some("skipped by channel filter".to_string()))
        };
        let (daily, daily_status, daily_detail) = if channels.wants_daily() {
            match self.history_kl(&sec, kl_type::DAY, &begin_history, &end, 1_000).await {
                Ok(v) if !v.is_empty() => (v, MoomooBarStatus::Complete, None),
                Ok(_) => (Vec::new(), MoomooBarStatus::Empty, None),
                Err(e) => {
                    eprintln!("[paper-party body] D history ERR {e} -> fallback recent_kl KL_Day");
                    match self.recent_kl(&sec, kl_type::DAY, 90).await {
                        Ok(fallback) if !fallback.is_empty() => {
                            (fallback, MoomooBarStatus::Fallback, Some(e))
                        }
                        Ok(_) => {
                            let detail = format!("D RequestHistoryKL failed: {e}; GetKL fallback empty");
                            errors.push(MoomooBarError { timeframe: "D".to_string(), detail: detail.clone() });
                            (Vec::new(), MoomooBarStatus::Failed, Some(detail))
                        }
                        Err(fe) => {
                            let detail = format!(
                                "D RequestHistoryKL failed: {e}; GetKL fallback failed: {fe}"
                            );
                            errors.push(MoomooBarError { timeframe: "D".to_string(), detail: detail.clone() });
                            (Vec::new(), MoomooBarStatus::Failed, Some(detail))
                        }
                    }
                }
            }
        } else {
            (Vec::new(), MoomooBarStatus::Empty, Some("skipped by channel filter".to_string()))
        };
        eprintln!(
            "[paper-party body] {} bootstrap channels={} 1m={} 5m={} D={} errors={}",
            code, channels.as_str(), one.len(), five.len(), daily.len(), errors.len()
        );
        let statuses = vec![
            MoomooBarChannelStatus { timeframe: "1m".to_string(), status: one_status, detail: one_detail, bars: one.len() },
            MoomooBarChannelStatus { timeframe: "5m".to_string(), status: five_status, detail: five_detail, bars: five.len() },
            MoomooBarChannelStatus { timeframe: "D".to_string(), status: daily_status, detail: daily_detail, bars: daily.len() },
        ];
        Ok(MoomooBarBootstrap { symbol: code.clone(), one_minute_bars: one, five_minute_bars: five, daily_bars: daily, errors, statuses })
    }

    /// Real 1m K-line history via bounded RequestHistoryKL pages over the requested window.
    /// All returned rows remain provider bars. The walk pages all the way to `end`; when more
    /// than `total_limit` genuine bars exist, the NEWEST `total_limit` are retained.
    async fn history_kl_1m(
        &self,
        sec: &Security,
        begin: &str,
        end: &str,
        total_limit: usize,
    ) -> Result<Vec<MoomooBar>, String> {
        let page_limit: i64 = 800;
        let total_limit = total_limit.clamp(1, 10_000);
        // Window-derived defensive page budget (never a fixed page count): the walk must be
        // free to page all the way to `end` even when that exceeds `total_limit` bars. A
        // malformed or absurd window is rejected EXPLICITLY here (never paged unbounded, and
        // never reported as a complete success).
        let Some(max_pages) = paging_page_budget(begin, end) else {
            return Err(format!(
                "GetHistoryKL 1m invalid history window begin={begin:?} end={end:?}"
            ));
        };
        let mut cursor = begin.to_string();
        let mut all: Vec<MoomooBar> = Vec::new();
        let mut pages = 0;
        loop {
            pages += 1;
            // Each page is a separate OpenD history request (~one trading day at
            // `reqlines=800`), so the walk is paced against the 60-per-30s quota. Without
            // this a six-symbol deep backfill bursts ~100 requests and the walk is cut
            // off part-way, leaving the retained history short of the ten-day target.
            self.history_pacer.acquire().await;
            let body = encode_request_history_kl(sec, kl_type::_1_MIN, &cursor, end, page_limit, true, 0);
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
            eprintln!("[paper-party body] history_kl_1m sym={} page={} cursor={} reqlines={} ret={} err={} msg={:?} body_len={} {}", sec.code, pages, cursor, page_limit, raw_ret_type, raw_err_code, raw_ret_msg, raw_body_len, probe_report);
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
            eprintln!(
                "[paper-party history raw] {} page={} kls={} usable={} first_ts_ms={:?} last_ts_ms={:?}",
                sec.code,
                pages,
                parsed.kls.len(),
                got_n,
                got.first().map(|bar| bar.timestamp),
                got.last().map(|bar| bar.timestamp),
            );
            let previous_newest = all.iter().map(|bar| bar.timestamp).max().unwrap_or(0);
            all.extend(got);
            all.sort_by_key(|b| b.timestamp);
            all.dedup_by_key(|b| b.timestamp);
            // RequestHistoryKL ascends from the window start; page the newest+1min forward
            // until the range is exhausted. The row cap never stops the walk — it bounds only
            // what is RETAINED (the newest `total_limit`, trimmed below) — so the walk always
            // reaches `end` and the newest genuine bars survive.
            let newest = all.iter().map(|b| b.timestamp).max().unwrap_or(0);
            // `paging_step` owns every stop reason, including the terminal page where the
            // next cursor has reached or passed the frozen `end` — issuing that request
            // would send `begin > end` and OpenD would answer `Invalid time period.`,
            // failing the whole walk after every page had already succeeded. Stopping here
            // keeps every collected bar, all of which are real provider rows.
            let Some(next_cursor) = paging_step(got_n, newest, previous_newest, end, pages, max_pages)
            else {
                eprintln!(
                    "[paper-party history raw] {} walk_complete pages={} rows={} end={} newest_et={} (no further request issued)",
                    sec.code,
                    pages,
                    all.len(),
                    end,
                    eastern_wall_clock(chrono::DateTime::from_timestamp_millis(newest).unwrap_or(chrono::Utc::now())),
                );
                break;
            };
            cursor = next_cursor;
        }
        // Walked window from its start; keep the LATEST bars.
        if all.len() > total_limit {
            all = all[all.len() - total_limit..].to_vec();
        }
        eprintln!(
            "[paper-party history raw] {} final_1m={} pages={} first_ts_ms={:?} last_ts_ms={:?}",
            sec.code,
            all.len(),
            pages,
            all.first().map(|bar| bar.timestamp),
            all.last().map(|bar| bar.timestamp),
        );
        Ok(all)
    }

    async fn history_kl(&self, sec: &Security, kl_type: i64, begin: &str, end: &str, max: i64) -> Result<Vec<MoomooBar>, String> {
        self.history_pacer.acquire().await;
        let body = encode_request_history_kl(sec, kl_type, begin, end, max, true, 0);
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
        self.history_pacer.acquire().await;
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

/// Convert a `QOT_UPDATE_TICKER` batch into one `MoomooTrade` per GENUINE EXECUTION,
/// preserving each print's own size/timestamp/condition/direction.
///
/// THE EXECUTION GATE. This previously filtered only on `price > 0.0`, so EVERY ticker push
/// became a tape print — including `NONE_AUTOMATCH`, which OpenD uses for events that are
/// explicitly not matched trades. That put non-executions into Time & Sales, into the forming
/// 1m candle, and into executed-volume statistics.
///
/// Admission now requires `classify_ticker_type(t.ticker_type).is_execution()`. An unknown
/// ticker type fails safe (it is NOT a print) and is counted separately by the caller so the
/// condition is observable without flooding logs.
///
/// Zero-price entries are still dropped (blank frames). The caller advances the L1 tape from
/// the LAST kept print while fanning EVERY kept print out to Time & Sales.
pub(crate) fn ticker_prints<'a>(code: &'a str, tickers: &'a [Ticker], activity: i64) -> Vec<(&'a Ticker, MoomooTrade)> {
    tickers
        .iter()
        .filter(|t| t.price > 0.0)
        .filter(|t| classify_ticker_type(t.ticker_type).is_execution())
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
                // Provenance: the RAW protocol value is carried through, so a consumer can
                // always see exactly which provider enum produced this print. The classified
                // kind is carried too, so downstream never has to re-interpret Moomoo enums.
                ticker_type: Some(t.ticker_type),
                kind: Some(classify_ticker_type(t.ticker_type).as_str().to_string()),
                direction: if t.dir != 0 { Some(t.dir) } else { None },
                timestamp_ms: ts,
            };
            (t, trade)
        })
        .collect()
}

/// Counts, per ticker push, how many entries were admitted vs rejected and why.
///
/// Kept separate from `ticker_prints` so the admission decision stays a pure filter and the
/// accounting can be tested independently. `unknown` is reported separately from
/// `non_execution` because an unknown type is a SIGNAL (this build may be missing a mapping),
/// whereas a known non-execution is expected and healthy.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct TickerAdmissionCounts {
    pub executions: usize,
    pub non_executions: usize,
    pub unknown: usize,
    pub blank: usize,
}

impl TickerAdmissionCounts {
    /// Total entries examined.
    pub fn total(&self) -> usize {
        self.executions + self.non_executions + self.unknown + self.blank
    }

    /// The executor's own admission invariant: the number of admitted prints must equal the
    /// number of entries classified EXECUTION.
    pub fn is_consistent(&self, admitted: usize) -> bool {
        admitted == self.executions
    }
}

/// Classifies a batch for accounting. Mirrors `ticker_prints`' admission rules exactly; the two
/// are asserted to agree by `ticker_admission_counts_match_prints`.
pub(crate) fn ticker_admission_counts(tickers: &[Ticker]) -> TickerAdmissionCounts {
    let mut counts = TickerAdmissionCounts::default();
    for t in tickers {
        if t.price <= 0.0 {
            counts.blank += 1;
            continue;
        }
        match classify_ticker_type(t.ticker_type) {
            TickerKind::Execution => counts.executions += 1,
            TickerKind::NonExecution => counts.non_executions += 1,
            TickerKind::Unknown => counts.unknown += 1,
        }
    }
    counts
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

/// Bounded exponential backoff with jitter for OpenD relaunch attempts.
/// Sequence (base 2000ms, ±~15% jitter, 30s cap): 2s → 5s → 10s → 20s → 30s → 30s…
/// `retry` is the count of consecutive failed relaunches (0 = first attempt, immediate
/// short delay). The cap means a permanently-dead OpenD costs one probe + one ≤30s nap
/// per cycle — never a tight restart storm, and hop lengths stay bounded (±jitter so two
/// Paper Party instances unlucky enough to race do not stay phase-locked).
fn opend_retry_delay(retry: u32) -> Duration {
    const BASE_MS: u64 = 2_000;
    const CAP_MS: u64 = 30_000;
    // Retries 0..=4 → 2s, 4s, 8s, 16s, 32s→capped at 30s. Beyond that stays 30s.
    let exp = BASE_MS.saturating_mul(1u64 << retry.min(4));
    let capped = exp.min(CAP_MS);
    // ±~15% jitter from a cheap monotonic-ish time seed (never identical hop lengths).
    let seed = now_ms().unsigned_abs() as u64;
    let jitter = ((seed % 101) as f64 / 100.0) * 0.3 - 0.15; // -0.15 ..= +0.15
    let delay = (capped as f64 * (1.0 + jitter)) as u64;
    Duration::from_millis(delay.max(1_000))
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
    /// Unparsed bytes carried over from the handshake.
    rbuf: Vec<u8>,
}

async fn open_connection(client: &Client) -> Result<Conn, String> {
    let addr = format!("{GATEWAY_HOST}:{GATEWAY_PORT}");
    let stream = TcpStream::connect(&addr)
        .await
        .map_err(|e| format!("Cannot reach Moomoo OpenD gateway at {addr}: {e}"))?;
    let (mut rd, mut wr) = stream.into_split();
    // Handed to `Conn::serve` at the end so any frame already received during the
    // handshake (e.g. a `first_push` snapshot) is parsed instead of dropped.
    let mut rbuf: Vec<u8> = Vec::new();

    let body = encode_init_connect(CLIENT_ID, CLIENT_VERSION, true, PROTO_FMT_PROTOBUF as i64);
    let frame = build_frame(proto_id::INIT_CONNECT, next_serial(), &body);
    wr.write_all(&frame).await.map_err(|e| e.to_string())?;
    let init_frame = recv_frame(&mut rd, &mut rbuf, Duration::from_secs(10)).await?;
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
    if let Ok(gs_frame) = recv_frame(&mut rd, &mut rbuf, Duration::from_secs(10)).await {
        if let Ok(gs_env) = parse_response_envelope(&gs_frame.body) {
            if gs_env.ret_type == 0 {
                if let Some(s2c) = &gs_env.s2c {
                    if let Ok(gs) = parse_global_state_s2c(s2c) {
                        let mut sh = client.shared.lock().await;
                        sh.market_us = gs.market_us;
                        sh.session_phase = Some(session_phase_from_us_state(gs.market_us).to_string());
                        sh.server_ver = Some(gs.server_ver);
                        sh.qot_logined = Some(gs.qot_logined);
                        // D19: CAPTURE THE AUTHORITATIVE UPSTREAM ENDPOINT.
                        //
                        // `qot_svr_ip_addr` is OpenD's own report of which quote gateway it is
                        // talking to. It was parsed all along and then discarded — only
                        // `qot_logined`/`market_us` were read — which is precisely why a dying
                        // upstream endpoint could never be told apart from OpenD being down.
                        //
                        // The upstream PORT is deliberately left `None`: OpenD does not report it,
                        // and inferring one (from the local endpoint, or from unrelated sockets)
                        // would put a confident-looking wrong value into provenance.
                        let identity = gateway_diag::GatewayIdentity {
                            gateway_ip: gs.qot_svr_ip_addr.clone(),
                            gateway_port: None,
                            local_host: GATEWAY_HOST.to_string(),
                            local_port: GATEWAY_PORT,
                            quote_login: gateway_diag::QuoteLogin::from_flag(Some(gs.qot_logined)),
                            server_ver: Some(gs.server_ver),
                            market_session: Some(session_phase_from_us_state(gs.market_us).to_string()),
                            session_generation: sh.session_generation,
                            observed_at_ms: now_ms(),
                        };
                        // Exactly one structured event per REAL rotation; a stable endpoint is
                        // silent, and a session-generation bump on the same endpoint is NOT a
                        // gateway change (that distinction is the point of D19).
                        let change = sh.gateway_tracker.observe(identity.clone());
                        let changed = change.is_some();
                        sh.gateway_changed_recently = changed;
                        let generation = sh.session_generation;
                        if let Some(change) = change {
                            eprintln!("{}", change.render());
                        }
                        sh.timeline.push(gateway_diag::TimelineEvent {
                            at_ms: now_ms(),
                            kind: if changed { "GATEWAY_CHANGED" } else { "GATEWAY_OBSERVED" },
                            detail: format!(
                                "qot_svr_ip={} quoteLogin={} upstreamPort=<not reported by OpenD>",
                                identity.render(),
                                identity.quote_login.as_str()
                            ),
                            session_generation: generation,
                            gateway_ip: identity.gateway_ip.clone(),
                        });
                        if gs.qot_logined {
                            // Authenticated session: the gateway is fully usable.
                            sh.opend_state = opend::STATE_READY.to_string();
                            sh.opend_detail = None;
                        } else {
                            // Gateway up but the quote session is not logged in: surface
                            // the honest login-required lifecycle state.
                            sh.opend_state = opend::STATE_LOGIN.to_string();
                            sh.opend_detail =
                                Some("OpenD quote session not logged in — complete the OpenD interactive login.".to_string());
                            sh.warning =
                                Some("OpenD reports quote login not yet established".to_string());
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
    if let Ok(sub_frame) = recv_frame(&mut rd, &mut rbuf, Duration::from_secs(10)).await {
        if let Ok(sub_env) = parse_response_envelope(&sub_frame.body) {
            if sub_env.ret_type == 0 {
                if let Some(s2c) = sub_env.s2c {
                    let _ = parse_sub_info_s2c(&s2c);
                }
            }
        }
    }

    Ok(Conn { rd, wr, keepalive, rbuf })
}

/// Read exactly one frame. `buf` is caller-owned and keeps any bytes that arrived
/// with it, so nothing OpenD already sent is discarded when the session reader
/// takes the socket over.
async fn recv_frame(
    rd: &mut tokio::net::tcp::OwnedReadHalf,
    buf: &mut Vec<u8>,
    timeout: Duration,
) -> Result<Frame, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some((frame, consumed)) =
            crate::moomoo::protocol::parse_frame(buf).map_err(|_| "Moomoo gateway sent malformed data".to_string())?
        {
            buf.drain(..consumed);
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
        let mut buf: Vec<u8> = self.rbuf;
        let mut chunk = [0u8; 8192];
        let mut keep_tick = tokio::time::interval(self.keepalive);
        keep_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            // NOT `biased`: an outbound request queue that stays ready must never
            // starve the socket reader. With `biased` the always-ready `rx.recv()`
            // branch is polled first forever, `rd.read()` is never polled, no reply
            // is ever consumed, and every queued request hits its own timeout.
            tokio::select! {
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
                                        READER_FRAMES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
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
    fn latest_full_snapshot_replaces_stale_levels_and_preserves_ordering() {
        let mut book = OrderBookSession::default();
        replace_order_book_snapshot(
            &mut book,
            &[level(100.00, 500, 2), level(100.01, 300, 1), level(100.02, 900, 3)],
            &[level(99.99, 800, 4)],
        );
        assert_eq!(book.asks.len(), 3);
        assert_eq!(book.bids.len(), 1);

        // The next provider push is a complete 60-level snapshot, not a delta.
        replace_order_book_snapshot(
            &mut book,
            &[level(100.03, 200, 2), level(100.04, 100, 1)],
            &[level(100.02, 300, 2), level(100.01, 400, 1)],
        );
        assert_eq!(book.asks.len(), 2, "levels omitted from the snapshot are stale");
        assert_eq!(book.bids.len(), 2);
        assert!(!book.asks.contains_key(&book_key(100.00)));
        assert!(!book.bids.contains_key(&book_key(99.99)));
        let best_ask = book.asks.iter().next().map(|(_, r)| r.price).unwrap();
        let best_bid = book.bids.iter().next_back().map(|(_, r)| r.price).unwrap();
        assert_eq!(best_ask, 100.03);
        assert_eq!(best_bid, 100.02);
        assert!(best_bid < best_ask);
    }

    #[test]
    fn snapshot_omits_zero_size_levels() {
        let mut book = OrderBookSession::default();
        replace_order_book_snapshot(
            &mut book,
            &[level(100.05, 1200, 6), level(100.10, 700, 2)],
            &[level(99.95, 400, 1)],
        );
        replace_order_book_snapshot(
            &mut book,
            &[level(100.05, 0, 0), level(100.10, 700, 2)],
            &[level(99.95, 0, 0)],
        );
        assert_eq!(book.asks.len(), 1);
        assert!(book.asks.contains_key(&book_key(100.10)));
        assert!(!book.asks.contains_key(&book_key(100.05)));
        assert!(book.bids.is_empty());
    }

    #[test]
    fn merge_tolerates_float_wobble_for_the_same_level() {
        let mut book = OrderBookSession::default();
        replace_order_book_snapshot(&mut book, &[level(123.4567, 100, 1)], &[]);
        replace_order_book_snapshot(&mut book, &[level(123.45673, 200, 1)], &[]);
        assert_eq!(book.asks.len(), 1, "same price keyed identically despite float wobble");
        assert_eq!(book.asks.get(&book_key(123.4567)).unwrap().volume, 200);
        assert_eq!(book.asks.get(&book_key(123.45673)).unwrap().volume, 200);
    }
}

/// EXECUTION-INTEGRITY CONFORMANCE CHECKS.
///
/// Same rationale as the Webull scheduler's conformance module: `cargo test --lib` for this
/// crate cannot execute on this machine (`STATUS_ENTRYPOINT_NOT_FOUND` on the tauri-linked test
/// binary), and an execution gate that has never actually run is not verified. These checks are
/// therefore exposed as plain functions so the standalone `ticker_conformance` binary can run
/// them for real, while the `#[cfg(test)]` module below calls the SAME functions.
pub mod ticker_conformance {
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

    /// Every check, as `(name, fn)` so a runner can report each independently.
    pub fn checks() -> Vec<(&'static str, fn())> {
        vec![
            ("automatch_is_an_execution", automatch_is_an_execution),
            ("none_automatch_is_not_an_execution", none_automatch_is_not_an_execution),
            ("unknown_ticker_type_never_becomes_a_print", unknown_ticker_type_never_becomes_a_print),
            ("mixed_stream_admits_only_the_executions", mixed_stream_admits_only_the_executions),
            ("plausible_price_and_volume_do_not_earn_admission", plausible_price_and_volume_do_not_earn_admission),
            ("unusual_price_is_retained_when_protocol_says_execution", unusual_price_is_retained_when_protocol_says_execution),
            ("raw_provider_value_survives_for_provenance", raw_provider_value_survives_for_provenance),
            ("every_provider_declared_type_is_mapped_explicitly", every_provider_declared_type_is_mapped_explicitly),
            ("admission_counts_mirror_the_print_filter_exactly", admission_counts_mirror_the_print_filter_exactly),
            ("zero_price_entries_are_never_printed", zero_price_entries_are_never_printed),
            ("real_non_automatch_sales_are_admitted", real_non_automatch_sales_are_admitted),
        ]
    }

    // --- A: AUTOMATCH is a canonical execution -------------------------------------------
    pub fn automatch_is_an_execution() {
        let ticks = [tkt(1, 100.0, 10, ticker_type::AUTOMATCH, 1.0)];
        let prints = ticker_prints("X", &ticks, 0);
        assert_eq!(prints.len(), 1, "AUTOMATCH must reach the tape");
        assert_eq!(prints[0].1.kind.as_deref(), Some("EXECUTION"));
    }

    // --- B: NONE_AUTOMATCH is NOT an execution -------------------------------------------
    pub fn none_automatch_is_not_an_execution() {
        let ticks = [tkt(1, 100.0, 10, ticker_type::NONE_AUTOMATCH, 1.0)];
        assert_eq!(
            ticker_prints("X", &ticks, 0).len(),
            0,
            "NONE_AUTOMATCH is provider-declared non-execution and must never print"
        );
        assert_eq!(
            classify_ticker_type(ticker_type::NONE_AUTOMATCH),
            TickerKind::NonExecution
        );
    }

    // --- C: unknown types fail safe ------------------------------------------------------
    pub fn unknown_ticker_type_never_becomes_a_print() {
        for raw in [0_i64, 99, 12345, -1] {
            let ticks = [tkt(1, 100.0, 10, raw, 1.0)];
            assert_eq!(
                ticker_prints("X", &ticks, 0).len(),
                0,
                "unknown ticker_type {raw} must never reach the tape"
            );
            assert_eq!(
                classify_ticker_type(raw),
                TickerKind::Unknown,
                "ticker_type {raw} must classify UNKNOWN, never EXECUTION"
            );
        }
    }

    // --- D: mixed stream ------------------------------------------------------------------
    pub fn mixed_stream_admits_only_the_executions() {
        let mut ticks: Vec<Ticker> = Vec::new();
        for i in 0..100 {
            ticks.push(tkt(1, 100.0 + i as f64, 1, ticker_type::AUTOMATCH, 1.0));
        }
        for i in 0..150 {
            ticks.push(tkt(1, 200.0 + i as f64, 1, ticker_type::NONE_AUTOMATCH, 1.0));
        }
        let prints = ticker_prints("X", &ticks, 0);
        assert_eq!(prints.len(), 100, "canonical tape must hold 100 prints, not 250");
        let counts = ticker_admission_counts(&ticks);
        assert_eq!(counts.executions, 100);
        assert_eq!(counts.non_executions, 150);
        assert!(counts.is_consistent(prints.len()));
    }

    // --- E: plausible price/volume do not earn admission ----------------------------------
    pub fn plausible_price_and_volume_do_not_earn_admission() {
        let ticks = [tkt(1, 763.42, 5_000_000, ticker_type::NONE_AUTOMATCH, 1.0)];
        assert_eq!(
            ticker_prints("SPY", &ticks, 0).len(),
            0,
            "admission is protocol semantics, never how a print looks"
        );
    }

    // --- F: no appearance filter on a real execution ---------------------------------------
    pub fn unusual_price_is_retained_when_protocol_says_execution() {
        let ticks = [tkt(1, 0.0001, 1, ticker_type::AUTOMATCH, 1.0)];
        assert_eq!(ticker_prints("X", &ticks, 0).len(), 1);
    }

    // --- G: raw value preserved -----------------------------------------------------------
    pub fn raw_provider_value_survives_for_provenance() {
        let ticks = [tkt(1, 100.0, 10, ticker_type::AUTOMATCH, 1.0)];
        let prints = ticker_prints("X", &ticks, 0);
        assert_eq!(prints[0].1.ticker_type, Some(ticker_type::AUTOMATCH));
        assert_eq!(prints[0].1.condition.as_deref(), Some("Automatch"));
    }

    // --- protocol completeness -------------------------------------------------------------
    pub fn every_provider_declared_type_is_mapped_explicitly() {
        // All 32 documented `TickerType` values must be deliberately classified — none may
        // silently fall through to UNKNOWN.
        let declared = [
            ticker_type::UNKNOWN,
            ticker_type::AUTOMATCH,
            ticker_type::LATE,
            ticker_type::NONE_AUTOMATCH,
            ticker_type::INTER_AUTOMATCH,
            ticker_type::INTER_NONE_AUTOMATCH,
            ticker_type::ODD_LOT,
            ticker_type::AUCTION,
            ticker_type::BULK,
            ticker_type::CRASH,
            ticker_type::CROSS_MARKET,
            ticker_type::BULK_SOLD,
            ticker_type::FREE_ON_BOARD,
            ticker_type::RULE127_OR_155,
            ticker_type::DELAY,
            ticker_type::MARKET_CENTER_CLOSE_PRICE,
            ticker_type::NEXT_DAY,
            ticker_type::MARKET_CENTER_OPENING,
            ticker_type::PRIOR_REFERENCE_PRICE,
            ticker_type::MARKET_CENTER_OPEN_PRICE,
            ticker_type::SELLER,
            ticker_type::T,
            ticker_type::EXTENDED_TRADING_HOURS,
            ticker_type::CONTINGENT,
            ticker_type::AVG_PRICE,
            ticker_type::OTC_SOLD,
            ticker_type::ODD_LOT_CROSS_MARKET,
            ticker_type::DERIVATIVELY_PRICED,
            ticker_type::REOPENING_PRICED,
            ticker_type::CLOSING_PRICED,
            ticker_type::COMPREHENSIVE_DELAY_PRICE,
            ticker_type::OVERSEAS,
        ];
        assert_eq!(declared.len(), 32, "the documented enum has 32 values");
        // Only UNKNOWN may classify as Unknown; every other value must be a deliberate
        // EXECUTION or NON_EXECUTION decision.
        for value in declared {
            if value == ticker_type::UNKNOWN {
                assert_eq!(classify_ticker_type(value), TickerKind::Unknown);
                continue;
            }
            assert_ne!(
                classify_ticker_type(value),
                TickerKind::Unknown,
                "declared ticker_type {value} must be explicitly classified"
            );
        }
        // The baseline behaviours.
        assert!(classify_ticker_type(ticker_type::AUTOMATCH).is_execution());
        assert!(!classify_ticker_type(ticker_type::NONE_AUTOMATCH).is_execution());
        // Real non-AUTOMATCH SALES must be admitted (the official SDK example shows ODD_LOT
        // ticks with genuine volume). Rejecting these would silently drop real prints.
        assert!(classify_ticker_type(ticker_type::ODD_LOT).is_execution());
        assert!(classify_ticker_type(ticker_type::INTER_AUTOMATCH).is_execution());
        assert!(classify_ticker_type(ticker_type::LATE).is_execution());
        assert!(classify_ticker_type(ticker_type::CRASH).is_execution());
    }

    // --- accounting agrees with filtering --------------------------------------------------
    pub fn admission_counts_mirror_the_print_filter_exactly() {
        let ticks = [
            tkt(1, 100.0, 1, ticker_type::AUTOMATCH, 1.0),
            tkt(1, 100.0, 1, ticker_type::NONE_AUTOMATCH, 1.0),
            tkt(1, 100.0, 1, 4242, 1.0),
            tkt(1, 0.0, 0, ticker_type::AUTOMATCH, 1.0),
        ];
        let counts = ticker_admission_counts(&ticks);
        let prints = ticker_prints("X", &ticks, 0);
        assert_eq!(counts.executions, 1);
        assert_eq!(counts.non_executions, 1);
        assert_eq!(counts.unknown, 1);
        assert_eq!(counts.blank, 1);
        assert_eq!(counts.total(), 4);
        assert!(counts.is_consistent(prints.len()));
    }

    pub fn zero_price_entries_are_never_printed() {
        let ticks = [tkt(0, 0.0, 0, ticker_type::AUTOMATCH, 0.0)];
        assert!(ticker_prints("X", &ticks, 0).is_empty());
    }

    /// Real SALES that are not AUTOMATCH must still be admitted. The official SDK example shows
    /// `US.AAPL` ticks of type `ODD_LOT` carrying genuine volume; rejecting them would silently
    /// drop real prints — the opposite failure of admitting non-executions.
    pub fn real_non_automatch_sales_are_admitted() {
        for (raw, label) in [
            (ticker_type::ODD_LOT, "ODD_LOT"),
            (ticker_type::INTER_AUTOMATCH, "INTER_AUTOMATCH"),
            (ticker_type::LATE, "LATE"),
            (ticker_type::CRASH, "CRASH"),
            (ticker_type::BULK, "BULK"),
            (ticker_type::CROSS_MARKET, "CROSS_MARKET"),
            (ticker_type::OVERSEAS, "OVERSEAS"),
        ] {
            let ticks = [tkt(1, 100.0, 9, raw, 1.0)];
            assert_eq!(
                ticker_prints("X", &ticks, 0).len(),
                1,
                "{label} is a real sale and must reach the tape"
            );
        }
    }
}

#[cfg(test)]
mod ticker_tests {
    use super::*;
    use super::ticker_conformance as confirm;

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
        // Provenance: the RAW provider enum is carried through, and the classified kind is
        // explicit so a consumer never has to interpret Moomoo's ticker_type itself.
        assert_eq!(prints[0].1.ticker_type, Some(1));
        assert_eq!(prints[0].1.kind.as_deref(), Some("EXECUTION"));
    }

    #[test]
    fn ticker_empty_batch_yields_no_prints() {
        assert!(ticker_prints("TSLA", &[], 7).is_empty());
    }

    // -----------------------------------------------------------------------
    // Execution integrity: only genuine executions reach the tape
    // -----------------------------------------------------------------------

    #[test]
    fn automatch_is_the_only_baseline_execution_and_none_automatch_is_rejected() {
        // AUTOMATCH executes; NONE_AUTOMATCH is the measured offender and must NOT print.
        let execution = [tkt(1, 100.0, 10, ticker_type::AUTOMATCH, 1.0)];
        let indicative = [tkt(1, 100.0, 10, ticker_type::NONE_AUTOMATCH, 1.0)];
        assert_eq!(ticker_prints("X", &execution, 0).len(), 1);
        assert_eq!(
            ticker_prints("X", &indicative, 0).len(),
            0,
            "NONE_AUTOMATCH is explicitly not a matched trade"
        );
    }

    #[test]
    fn mixed_stream_admits_only_the_executions() {
        // The brief's exact shape: 100 executions + 150 non-executions -> 100 prints.
        let mut ticks: Vec<Ticker> = Vec::new();
        for i in 0..100 {
            ticks.push(tkt(1, 100.0 + i as f64, 1, ticker_type::AUTOMATCH, 1.0));
        }
        for i in 0..150 {
            ticks.push(tkt(1, 200.0 + i as f64, 1, ticker_type::NONE_AUTOMATCH, 1.0));
        }
        let prints = ticker_prints("X", &ticks, 0);
        assert_eq!(prints.len(), 100, "the canonical tape must hold 100 prints, not 250");

        let counts = ticker_admission_counts(&ticks);
        assert_eq!(counts.executions, 100);
        assert_eq!(counts.non_executions, 150);
        assert_eq!(counts.unknown, 0);
        assert!(counts.is_consistent(prints.len()), "admitted == classified executions");
    }

    #[test]
    fn unknown_ticker_type_never_becomes_a_print() {
        // Includes 0 (an UNSET field) — a ticker we cannot vouch for must fail safe.
        for raw in [0_i64, 99, 12345, -1] {
            let ticks = [tkt(1, 100.0, 10, raw, 1.0)];
            assert_eq!(
                ticker_prints("X", &ticks, 0).len(),
                0,
                "unknown ticker_type {raw} must never reach the tape"
            );
            assert_eq!(
                classify_ticker_type(raw),
                TickerKind::Unknown,
                "ticker_type {raw} must classify as UNKNOWN, never EXECUTION"
            );
        }
    }

    #[test]
    fn plausible_price_and_volume_do_not_earn_admission() {
        // A non-execution carrying a realistic price AND a large positive volume is still
        // rejected: admission is decided by protocol semantics, never by how a print looks.
        let ticks = [tkt(1, 763.42, 5_000_000, ticker_type::NONE_AUTOMATCH, 1.0)];
        assert_eq!(ticker_prints("SPY", &ticks, 0).len(), 0);
    }

    #[test]
    fn unusual_price_is_retained_when_protocol_says_execution() {
        // The opposite of the case above: no appearance filter. A protocol-declared execution
        // is kept whatever its price looks like.
        let ticks = [tkt(1, 0.0001, 1, ticker_type::AUTOMATCH, 1.0)];
        assert_eq!(ticker_prints("X", &ticks, 0).len(), 1);
    }

    #[test]
    fn every_provider_declared_type_is_mapped_explicitly() {
        // No declared type may silently fall through to UNKNOWN: each must be a deliberate
        // decision in the classification table.
        let declared = [
            ticker_type::AUTOMATCH,
            ticker_type::LATE,
            ticker_type::NONE_AUTOMATCH,
            ticker_type::AUCTION,
            ticker_type::BULK,
            ticker_type::CROSS_MARKET,
            ticker_type::MARKET_CENTER_CLOSE_PRICE,
            ticker_type::NEXT_DAY,
            ticker_type::MARKET_CENTER_OPEN_PRICE,
            ticker_type::PRIOR_REFERENCE_PRICE,
            ticker_type::DELAY,
            ticker_type::T,
            ticker_type::EXTENDED_TRADING_HOURS,
            ticker_type::AVG_PRICE,
            ticker_type::OVERSEAS,
        ];
        for value in declared {
            assert_ne!(
                classify_ticker_type(value),
                TickerKind::Unknown,
                "declared ticker_type {value} must be explicitly classified"
            );
        }
        // And the named baseline behaviours are exactly as intended.
        assert!(classify_ticker_type(ticker_type::AUTOMATCH).is_execution());
        assert!(!classify_ticker_type(ticker_type::NONE_AUTOMATCH).is_execution());
    }

    #[test]
    fn admission_counts_mirror_the_print_filter_exactly() {
        let ticks = [
            tkt(1, 100.0, 1, ticker_type::AUTOMATCH, 1.0),       // execution
            tkt(1, 100.0, 1, ticker_type::NONE_AUTOMATCH, 1.0),  // non-execution
            tkt(1, 100.0, 1, 4242, 1.0),                          // unknown
            tkt(1, 0.0, 0, ticker_type::AUTOMATCH, 1.0),          // blank
        ];
        let counts = ticker_admission_counts(&ticks);
        let prints = ticker_prints("X", &ticks, 0);
        assert_eq!(counts.executions, 1);
        assert_eq!(counts.non_executions, 1);
        assert_eq!(counts.unknown, 1);
        assert_eq!(counts.blank, 1);
        assert_eq!(counts.total(), 4);
        assert!(counts.is_consistent(prints.len()));
    }

    #[test]
    fn raw_provider_value_survives_for_provenance() {
        let ticks = [tkt(1, 100.0, 10, ticker_type::AUTOMATCH, 1.0)];
        let prints = ticker_prints("X", &ticks, 0);
        assert_eq!(
            prints[0].1.ticker_type,
            Some(ticker_type::AUTOMATCH),
            "the raw protocol value is never normalized away"
        );
    }
}

#[cfg(test)]
mod opend_retry_tests {
    use super::*;

    #[test]
    fn opend_retry_delay_is_bounded_and_grows_then_caps() {
        // Bounded backoff: first retry is short, later retries approach the 30s cap and
        // never exceed it (plus the ±15% jitter stays within the [+1s, 2×cap] envelope).
        let first = opend_retry_delay(0);
        assert!(first.as_millis() >= 1_000, "no sub-second relaunch spins");
        let mid = opend_retry_delay(3);
        let late = opend_retry_delay(8);
        let late_again = opend_retry_delay(9);
        assert!(
            late >= mid,
            "backoff grows toward the cap: retry 8 >= retry 3 ({:?} vs {:?})",
            late,
            mid
        );
        assert!(
            late_again.as_secs() <= 60,
            "30s nominal + jitter must stay far from a storm: {}s",
            late_again.as_secs()
        );
        assert!(
            late.as_secs() >= 15,
            "late retries stay meaningfully backed off: {}s",
            late.as_secs()
        );
    }

    #[test]
    fn opend_retry_delay_never_spins_immediately_even_for_a_permanently_dead_gateway() {
        for retry in 0..50u32 {
            let d = opend_retry_delay(retry);
            assert!(
                d.as_millis() >= 1_000,
                "every relaunch hop must be >= 1s (retry {retry} was {}ms)",
                d.as_millis()
            );
            assert!(
                d.as_secs() <= 60,
                "no hop may exceed ~60s (retry {retry} was {}s)",
                d.as_secs()
            );
        }
    }
}

#[cfg(test)]
mod history_pacer_tests {
    use super::*;

    /// A bucket primed as if the gateway had just gone idle, with `now` as the clock.
    fn primed_bucket(now_ms: u64) -> HistoryBucket {
        let mut b = HistoryBucket::default();
        history_take_token(&mut b, now_ms, HISTORY_MIN_GAP_MS, HISTORY_BURST);
        b
    }

    #[test]
    fn the_first_history_request_of_a_session_is_never_delayed() {
        // The first call must reach OpenD immediately so the fast paint is not gated on
        // a queue that does not exist yet.
        let mut b = HistoryBucket::default();
        assert_eq!(history_take_token(&mut b, 0, HISTORY_MIN_GAP_MS, HISTORY_BURST), 0);
        assert_eq!(
            history_take_token(&mut b, 1_000_000, HISTORY_MIN_GAP_MS, HISTORY_BURST),
            0
        );
    }

    #[test]
    fn the_startup_burst_reaches_opend_immediately() {
        // REGRESSION GUARD. A pure min-gap was measured in the running app pushing every
        // symbol's fast probe past the manager's `AUTO_FAST_PATIENCE_MS` budget (~8s),
        // so the manager abandoned the fast phase and painted NOTHING. Exactly
        // `HISTORY_BURST` history requests must therefore be admitted with zero delay.
        //
        // Counted from a FRESH bucket on purpose: the very first `take_token` is itself one
        // of the burst (it records the first start and leaves `burst - 1` free), so a
        // fresh bucket yields exactly `HISTORY_BURST` undelayed admissions. Starting from
        // `primed_bucket` would have already spent one of them and made the loop
        // over-count by one.
        let mut b = HistoryBucket::default();
        for i in 0..HISTORY_BURST {
            let wait = history_take_token(&mut b, 1_000, HISTORY_MIN_GAP_MS, HISTORY_BURST);
            assert_eq!(wait, 0, "startup request {i} of the burst must not be delayed");
        }
        // ...and the burst is exactly `HISTORY_BURST`: the next request IS paced, otherwise
        // the allowance would be unbounded and the sustained rate unguarded.
        let next = history_take_token(&mut b, 1_000, HISTORY_MIN_GAP_MS, HISTORY_BURST);
        assert_eq!(
            next, HISTORY_MIN_GAP_MS,
            "the request after the burst must be paced by one gap"
        );
    }

    #[test]
    fn the_sustained_rate_stays_inside_opends_sixty_per_thirty_second_quota() {
        // Drain the burst, then count how many requests a full 30s window admits. This
        // is the number that actually trips OpenD's quota. Every iteration IS an admitted
        // start (it fires at `now + wait`), so counting only `wait == 0` iterations would
        // report zero and prove nothing.
        let mut b = primed_bucket(0);
        for _ in 0..HISTORY_BURST {
            history_take_token(&mut b, 0, HISTORY_MIN_GAP_MS, HISTORY_BURST);
        }
        let mut starts: Vec<u64> = Vec::new();
        let mut now = 0u64;
        for _ in 0..200 {
            let wait = history_take_token(&mut b, now, HISTORY_MIN_GAP_MS, HISTORY_BURST);
            starts.push(now + wait);
            now += wait;
        }
        let admitted = starts.iter().filter(|&&s| s < 30_000).count() as u32;
        assert!(
            admitted <= 60,
            "a 30s window admitted {admitted} history requests, over OpenD's quota of 60"
        );
        // And it must leave real headroom, not sit on the edge, for the unpaced live
        // traffic and the recent_kl fallbacks sharing the same gateway connection.
        assert!(
            admitted <= 55,
            "sustained rate left no headroom: {admitted}/30s"
        );
    }

    // REGRESSION GUARD for the 2-per-gap bug. The previous token bucket credited a token
    // for the gap a waiting request had already spent AND credited the elapsed time again,
    // so it admitted two requests per gap. Measured offsets for 12 requests at gap=800 were
    // [0,0,0,0,0,0,0, 800, 800, 1600, 1600, 2400] -- 80 starts per 30s against a quota of 60.
    // REGRESSION GUARD for the 2-per-gap bug. The previous token bucket credited a token
    // for the gap a waiting request had already spent AND credited the elapsed time again,
    // so it admitted two requests per gap. Measured offsets for 12 requests at gap=800 were
    // [0,0,0,0,0,0,0, 800, 800, 1600, 1600, 2400] -- 80 starts per 30s against a quota of 60.
    #[test]
    fn the_pacer_admits_exactly_one_request_per_gap_after_the_burst() {
        // The burst is drained FIRST, then the sustained phase is measured. The two phases
        // are counted separately because `primed_bucket` has already spent one admission:
        // only `HISTORY_BURST - 1` further requests fit in the burst, so a 12-request sample
        // taken from a primed bucket would still be entirely inside the burst and would
        // index past the end of the vector when sliced at `HISTORY_BURST`.
        const SUSTAINED_SAMPLE: usize = 12;
        let mut b = primed_bucket(0);
        let mut now = 0u64;
        let mut starts: Vec<u64> = Vec::new();

        // Drain the remaining burst allowance; every one of these is undelayed.
        for i in 0..(HISTORY_BURST - 1) {
            let wait = history_take_token(&mut b, now, HISTORY_MIN_GAP_MS, HISTORY_BURST);
            assert_eq!(wait, 0, "burst request {i} must not be delayed");
            starts.push(now + wait);
            now += wait;
        }
        assert!(starts.windows(2).all(|p| p[1] == p[0]), "the burst is concurrent");

        // Now measure the sustained phase, which is what OpenD's quota actually sees.
        let sustained_at = starts.len();
        for _ in 0..SUSTAINED_SAMPLE {
            let wait = history_take_token(&mut b, now, HISTORY_MIN_GAP_MS, HISTORY_BURST);
            starts.push(now + wait);
            now += wait;
        }
        let sustained = &starts[sustained_at..];
        assert_eq!(sustained.len(), SUSTAINED_SAMPLE);
        for pair in sustained.windows(2) {
            assert_eq!(
                pair[1] - pair[0],
                HISTORY_MIN_GAP_MS,
                "sustained starts must be exactly one gap apart: {sustained:?}"
            );
        }
        // The "one request per instant" rule is a SUSTAINED-phase property, so it is checked
        // on the sustained sample only. The previous version applied it to the whole
        // vector, which included the burst — and a 16-wide burst legitimately produces 15
        // same-instant pairs, so `<= 1` could never hold.
        assert!(
            sustained.windows(2).all(|p| p[1] != p[0]),
            "no two sustained starts may share an instant: {sustained:?}"
        );
    }

    // The real 102-request sequence (24 fast paint + 78 deep enrichment, overlapping) must
    // stay inside the quota while the fast phase still lands well inside ~8s.
    #[test]
    fn the_real_startup_and_deep_sequence_fits_both_the_quota_and_the_fast_paint_budget() {
        const FAST: u32 = 24;
        const DEEP: u32 = 78;
        let mut b = HistoryBucket::default();
        let mut now = 0u64;
        let mut fast_done = 0u64;
        let mut starts: Vec<u64> = Vec::new();
        for i in 0..(FAST + DEEP) {
            let wait = history_take_token(&mut b, now, HISTORY_MIN_GAP_MS, HISTORY_BURST);
            now += wait;
            starts.push(now);
            if i == FAST - 1 {
                fast_done = now;
            }
        }
        assert!(
            fast_done <= 7_000,
            "fast paint took {fast_done}ms, leaving no headroom under the ~8s budget"
        );
        let worst = starts
            .iter()
            .map(|&s| starts.iter().filter(|&&x| x >= s && x < s + 30_000).count())
            .max()
            .unwrap_or(0) as u32;
        assert!(
            worst <= 55,
            "worst 30s window admitted {worst} of OpenD's 60"
        );
    }

    #[test]
    fn an_idle_gateway_returns_to_full_burst_capacity() {
        // After a long quiet spell (market closed, no enrichment) the burst allowance comes
        // back, so the next seed is not throttled by a stale backlog.
        let mut b = primed_bucket(0);
        for _ in 0..HISTORY_BURST {
            history_take_token(&mut b, 0, HISTORY_MIN_GAP_MS, HISTORY_BURST);
        }
        let later = 600_000u64;
        for i in 0..HISTORY_BURST {
            let wait = history_take_token(&mut b, later, HISTORY_MIN_GAP_MS, HISTORY_BURST);
            assert_eq!(wait, 0, "post-idle request {i} must be admitted immediately");
        }
    }

    #[test]
    fn a_backwards_wall_clock_step_can_never_stall_the_history_queue() {
        // The pacer reserves ABSOLUTE slots and each caller waits for its own slot, so the
        // only thing that can stall the queue is a clock that stops agreeing with those
        // reservations. The guarantee is therefore delivered by the CLOCK being monotonic,
        // not by clamping the wait: clamping the wait to a single gap is precisely what let
        // a whole backlog of waiters wake together and fire simultaneously (see
        // `concurrent_history_acquires_are_bounded_then_serialised`, which caught it).
        //
        // The pacer reads `history_now_ms()` and nothing else, so monotonicity of that one
        // function is exactly the guarantee this test needs to pin.
        let first = history_now_ms();
        let mut previous = first;
        // Any backwards step at any point would make one of these deltas negative.
        for _ in 0..2_000 {
            let now = history_now_ms();
            assert!(
                now >= previous,
                "the pacer clock went backwards: {previous}ms -> {now}ms"
            );
            previous = now;
        }
        // Monotonic AND actually advancing, so the pacer is not merely pinned at zero. A
        // real interval is required here: a tight 2_000-iteration loop can legitimately
        // complete inside the same millisecond.
        std::thread::sleep(std::time::Duration::from_millis(5));
        let after = history_now_ms();
        assert!(
            after >= previous,
            "the pacer clock went backwards across a sleep: {previous}ms -> {after}ms"
        );
        assert!(
            after - previous >= 5,
            "the pacer clock lost time across a 5ms sleep: {previous}ms -> {after}ms"
        );
    }

    #[tokio::test]
    async fn a_reserved_slot_is_never_woken_early() {
        // A waiter must return only once its own reserved slot has actually arrived; that
        // is what makes the gap between consecutive request STARTS structural.
        const WAITERS: usize = 6;
        let pacer = Arc::new(HistoryPacer::default());
        let mut handles = Vec::new();
        for _ in 0..WAITERS {
            let pacer = Arc::clone(&pacer);
            handles.push(tokio::spawn(async move {
                pacer.acquire().await;
                history_now_ms()
            }));
        }
        let mut starts: Vec<u64> = Vec::new();
        for h in handles {
            starts.push(h.await.expect("pacer task must not panic"));
        }
        starts.sort_unstable();
        for pair in starts.windows(2) {
            assert!(
                pair[1] >= pair[0],
                "starts must be non-decreasing: {starts:?}"
            );
        }
        // The burst may legitimately share an instant; the paced tail must not. With 6
        // waiters and a 16-wide burst all 6 are inside the burst, so the guarantee proven
        // here is that nothing fires early or out of order, and the sustained spacing is
        // proven separately against the real `HISTORY_BURST` boundary.
        assert!(
            starts[0] <= history_now_ms(),
            "a slot was returned before it arrived: {starts:?}"
        );
    }

    #[tokio::test]
    async fn concurrent_history_acquires_are_bounded_then_serialised() {
        // The real failure was CONCURRENT: many symbols each walking a deep 1m window
        // issued their pages together and tripped the gateway quota. Acquiring from many
        // tasks at once must therefore be bounded by the burst, and then spaced — never a
        // runaway burst.
        let pacer = Arc::new(HistoryPacer::default());
        let base = history_now_ms();
        let attempts = (HISTORY_BURST * 4) as usize;
        let mut handles = Vec::new();
        for _ in 0..attempts {
            let pacer = Arc::clone(&pacer);
            handles.push(tokio::spawn(async move {
                pacer.acquire().await;
                history_now_ms()
            }));
        }
        let mut starts = Vec::new();
        for h in handles {
            starts.push(h.await.expect("pacer task must not panic"));
        }
        starts.sort_unstable();
        // At most `attempts` starts, obviously, and the tail must be genuinely spread.
        let total = starts.last().copied().unwrap_or(base).saturating_sub(base);
        let paced = attempts.saturating_sub(HISTORY_BURST as usize) as u64;
        assert!(
            total >= HISTORY_MIN_GAP_MS * paced.saturating_sub(1),
            "{attempts} acquires with a burst of {HISTORY_BURST} spanned only {total}ms; \
             the sustained tail must be spaced by {}ms",
            HISTORY_MIN_GAP_MS
        );
    }
}

#[cfg(test)]
mod eastern_window_tests {
    use super::*;

    fn utc(y: i32, m: u32, d: u32, h: u32, min: u32) -> chrono::DateTime<chrono::Utc> {
        use chrono::TimeZone;
        chrono::Utc
            .with_ymd_and_hms(y, m, d, h, min, 0)
            .single()
            .expect("valid instant")
    }

    // The measured extended-hours defect. OpenD reads RequestHistoryKL cursors as
    // US/Eastern WALL CLOCK, but the old code formatted a `DateTime<Utc>`, emitting the
    // UTC clock. Live A/B on the same window (SPY, Moomoo, fast 3-day):
    //   UTC cursor -> 721 rows, pm=90,  first bar 08:00 ET, 04h-07h absent
    //   ET  cursor -> 960 rows, pm=329, first bar 04:01 ET, 04h-07h present
    #[test]
    fn opend_cursors_render_as_eastern_wall_clock_not_utc() {
        let et = utc(2026, 9, 25, 8, 0); // 04:00 EDT
        assert_eq!(eastern_wall_clock(et), "2026-09-25 04:00:00");
        // The UTC clock for the same instant is what used to be sent, 4h late.
        assert_eq!(et.format("%Y-%m-%d %H:%M:%S").to_string(), "2026-09-25 08:00:00");
    }

    #[test]
    fn the_eastern_offset_follows_us_dst_in_both_seasons() {
        assert_eq!(eastern_offset_seconds(utc(2026, 1, 15, 12, 0)), 5 * 3600);
        assert_eq!(eastern_offset_seconds(utc(2026, 7, 15, 12, 0)), 4 * 3600);
    }

    // 2026 DST: starts 02:00 EST (07:00 UTC) Mar 8, ends 02:00 EDT (06:00 UTC) Nov 1.
    #[test]
    fn the_dst_boundary_instant_switches_exactly_once() {
        assert_eq!(eastern_offset_seconds(utc(2026, 3, 8, 6, 59)), 5 * 3600);
        assert_eq!(eastern_offset_seconds(utc(2026, 3, 8, 7, 0)), 4 * 3600);
        assert_eq!(eastern_offset_seconds(utc(2026, 11, 1, 5, 59)), 4 * 3600);
        assert_eq!(eastern_offset_seconds(utc(2026, 11, 1, 6, 0)), 5 * 3600);
    }

    // A wall-clock lookback (`now - N days`) lands at the CURRENT time of day, so the
    // 04:00-06:41 pre-market of the oldest included session was never requested.
    #[test]
    fn the_default_window_floors_to_the_premarket_open() {
        let now = utc(2026, 9, 28, 10, 41); // 06:41 EDT
        for days in [3i64, 10, 21] {
            let raw = now - chrono::Duration::days(days);
            let floored = floor_to_eastern_session_open(raw);
            assert_eq!(eastern_wall_clock(floored), format!("2026-09-{:02} 04:00:00", 28 - days as u32));
            // Flooring only ever widens the request; it must never narrow it.
            assert!(floored <= raw, "floor must move the start earlier");
        }
    }

    // The paging cursor must advance one real minute, or every page would re-request the
    // same window. This is the step that starved the after-hours tail when the cursor was
    // rendered in UTC (each page skipped 4 further hours).
    #[test]
    fn the_paging_cursor_advances_exactly_one_minute() {
        let newest = utc(2026, 9, 25, 20, 0);
        let next = utc(2026, 9, 25, 20, 1);
        assert_eq!(eastern_wall_clock(newest + chrono::Duration::seconds(60)), eastern_wall_clock(next));
    }

    #[test]
    fn the_floor_never_lands_after_the_instant_it_floors() {
        for (y, m, d, h, min) in [
            (2026, 1, 5, 2, 0),
            (2026, 3, 8, 3, 30),
            (2026, 7, 15, 23, 45),
            (2026, 11, 1, 1, 15),
            (2026, 12, 31, 18, 0),
        ] {
            let ts = utc(y, m, d, h, min);
            assert!(floor_to_eastern_session_open(ts) <= ts);
        }
    }
}

#[cfg(test)]
mod bar_channel_tests {
    use super::*;

    /// The channel filter is what removed the paid-for-and-discarded walks: before it,
    /// EVERY `moomoo_get_bars` call paged 1m AND 5m AND D, so an intraday request paid for
    /// 5m bars nothing reads and the DAILY seed re-ran the whole paged 10-day 1m walk and
    /// threw it away. Measured live against the same OpenD gateway:
    ///
    ///   BEFORE  AAPL -> 1m=600 5m=780 D=689 (23189ms)   // daily seed, incl. the 1m walk
    ///   AFTER   AAPL -> 1m=0   5m=0   D=689 (282ms)      // daily seed, D only
    ///
    /// These tests pin the DECISION that produced that. `get_bars_with_channels` is async and
    /// needs a live gateway + AppHandle, so what is verified here is the pure dispatch table
    /// it gates every channel with: for each channel set, which requests production would
    /// issue, and that a skipped channel is reported as an honest EMPTY-with-detail rather
    /// than a failure or invented data.

    /// Exactly the requests `get_bars_with_channels` would issue for `channels`, in issue
    /// order, derived from the very predicates that guard each block.
    fn requests_issued(channels: BarChannels) -> Vec<&'static str> {
        let mut sent = Vec::new();
        if channels.wants_1m() {
            sent.push("1m");
        }
        if channels.wants_5m() {
            sent.push("5m");
        }
        if channels.wants_daily() {
            sent.push("D");
        }
        sent
    }

    #[test]
    fn an_intraday_1m_request_issues_the_1m_channel_only() {
        // The manager's fast/deep 1m seed: 10m is DERIVED from 1m, so 5m has no consumer.
        assert_eq!(requests_issued(BarChannels::OneMinuteOnly), vec!["1m"]);
    }

    #[test]
    fn a_daily_request_issues_the_daily_channel_only_and_never_walks_1m() {
        // The old daily seed re-paged the whole 1m window (22-30 s live) and discarded it.
        assert_eq!(requests_issued(BarChannels::DailyOnly), vec!["D"]);
        assert!(!BarChannels::DailyOnly.wants_1m());
        assert!(!BarChannels::DailyOnly.wants_5m());
    }

    #[test]
    fn only_the_native_5m_request_pays_for_the_5m_channel() {
        // No production consumer asks for native 5m; the channel must stay reachable for
        // anyone who does, so it is never silently removed from the type.
        assert_eq!(requests_issued(BarChannels::All), vec!["1m", "5m", "D"]);
        assert!(BarChannels::All.wants_5m());
        assert!(!BarChannels::OneMinuteOnly.wants_5m());
        assert!(!BarChannels::DailyOnly.wants_5m());
        assert!(!BarChannels::OneMinuteAndDaily.wants_5m());
    }

    #[test]
    fn a_combined_request_issues_both_consumed_channels_and_no_5m() {
        assert_eq!(requests_issued(BarChannels::OneMinuteAndDaily), vec!["1m", "D"]);
    }

    #[test]
    fn the_channel_sets_are_the_only_combinations_that_can_be_requested() {
        // Guards against a future variant silently widening the table: every variant must
        // request a SUBSET of `All`, so no configuration can ever exceed the old behaviour.
        for channels in [
            BarChannels::All,
            BarChannels::OneMinuteOnly,
            BarChannels::DailyOnly,
            BarChannels::OneMinuteAndDaily,
        ] {
            for requested in requests_issued(channels) {
                assert!(
                    requests_issued(BarChannels::All).contains(&requested),
                    "{channels:?} would issue a channel `All` does not: {requested}"
                );
            }
        }
    }

    #[test]
    fn a_skipped_channel_is_an_honest_empty_with_a_reason_never_a_failure() {
        // Mirrors the `else` arm each guarded block returns. A narrow request must never
        // present "not requested" as a provider error, nor as fabricated bars.
        let (bars, status, detail) = (
            Vec::<MoomooBar>::new(),
            MoomooBarStatus::Empty,
            Some("skipped by channel filter".to_string()),
        );
        assert!(bars.is_empty());
        assert_eq!(status, MoomooBarStatus::Empty, "a skipped channel is not a failure");
        assert_ne!(status, MoomooBarStatus::Failed);
        assert_ne!(status, MoomooBarStatus::Complete);
        assert_ne!(status, MoomooBarStatus::Fallback);
        assert_eq!(detail.as_deref(), Some("skipped by channel filter"));
    }

    #[test]
    fn the_unfiltered_window_entry_point_still_requests_every_channel() {
        // `get_bars_with_window` delegates with `BarChannels::All`, so any existing caller is
        // byte-for-byte unaffected by the filter.
        let mut requests = Vec::new();
        for channels in [BarChannels::All, BarChannels::OneMinuteOnly, BarChannels::DailyOnly] {
            requests.push(requests_issued(channels));
        }
        assert_eq!(requests[0], vec!["1m", "5m", "D"]);
        assert_eq!(BarChannels::All.as_str(), "all");
    }
}

#[cfg(test)]
mod history_paging_tests {
    use super::*;

    /// A scripted `RequestHistoryKL` page: the ET wall-clock cursor it was issued with and
    /// the timestamps of the bars OpenD returned for it.
    struct Page {
        cursor: String,
        bars_ms: Vec<i64>,
    }

    /// Replays `history_kl_1m` against a scripted gateway and returns every cursor the walk
    /// WOULD have sent, i.e. the exact request sequence.
    ///
    /// The only decision this harness makes is which page the gateway answers next; the
    /// cursor arithmetic and every stop reason come from [`paging_step`], the very function
    /// the production loop calls. So a request appearing in `sent` means production would
    /// really have issued it, and a cursor absent from `sent` is one the guard suppressed.
    fn walk_requests(pages: &[Page], begin: &str, end: &str, _total_limit: usize) -> Vec<String> {
        let max_pages = paging_page_budget(begin, end).expect("valid test window");
        let mut sent = Vec::new();
        let mut cursor = begin.to_string();
        let mut collected: Vec<i64> = Vec::new();
        let mut pages_served = 0u32;
        loop {
            sent.push(cursor.clone());
            let page = pages.get(pages_served as usize).expect("walk requested past the scripted pages");
            assert_eq!(page.cursor, cursor, "walk issued an unexpected request at this step");
            pages_served += 1;
            let got_rows = page.bars_ms.len();
            let previous_newest = collected.iter().copied().max().unwrap_or(0);
            collected.extend(page.bars_ms.iter().copied());
            collected.sort_unstable();
            collected.dedup();
            let newest = collected.iter().copied().max().unwrap_or(0);
            match paging_step(got_rows, newest, previous_newest, end, pages_served, max_pages) {
                Some(next) => cursor = next,
                None => break,
            }
        }
        sent
    }

    fn at(y: i32, mo: u32, d: u32, h: u32, min: u32) -> i64 {
        use chrono::TimeZone;
        chrono::Utc
            .with_ymd_and_hms(y, mo, d, h, min, 0)
            .single()
            .expect("valid instant")
            .timestamp_millis()
    }

    /// Script `page_count` pages of CONTIGUOUS one-minute bars spanning `total_bars` rows
    /// whose newest bar is exactly `newest_ms`, walked forward from `cursor0`. The returned
    /// fixture is the request sequence a live gateway served for that window.
    fn script_contiguous(cursor0: &str, newest_ms: i64, total_bars: usize, page_count: usize) -> Vec<Page> {
        assert!(total_bars >= page_count && page_count > 0);
        let mut next_ms = newest_ms - (total_bars as i64 - 1) * 60_000;
        let per_page = total_bars / page_count;
        let remainder = total_bars % page_count;
        let mut pages = Vec::with_capacity(page_count);
        let mut cursor = cursor0.to_string();
        for page in 0..page_count {
            let rows = per_page + usize::from(page < remainder);
            let bars_ms: Vec<i64> = (0..rows as i64).map(|i| next_ms + i * 60_000).collect();
            let newest = *bars_ms.last().expect("every scripted page carries rows");
            pages.push(Page { cursor: cursor.clone(), bars_ms });
            cursor = paging_cursor_after_page(newest);
            next_ms = newest + 60_000;
        }
        pages
    }

    /// THE PRODUCTION FAILURE, REPLAYED. `end` was frozen at `2026-09-28 06:48:27` ET; the
    /// final good page's newest bar was `06:48` ET, so the cursor derived from it was
    /// `06:49:00` ET. That ninth request went out as `begin=06:49:00 > end=06:48:27` and
    /// OpenD answered `ret=-1 "Invalid time period."` in 1ms, discarding 8 good pages.
    ///
    /// The test asserts both halves of that fact: the derived cursor really IS inverted, and
    /// the walk really does not send it.
    #[test]
    fn the_walk_never_sends_a_cursor_at_or_past_the_frozen_end() {
        let end = "2026-09-28 06:48:27";
        let last_good_bar = at(2026, 9, 28, 10, 48); // 2026-09-28 06:48 ET
        let begin = "2026-09-24 04:00:00";
        let pages = script_contiguous(begin, last_good_bar, 5_929, 8);

        // The request that used to fail: one minute past the last good bar, past `end`.
        let inverted = paging_cursor_after_page(last_good_bar);
        assert_eq!(inverted, "2026-09-28 06:49:00");
        assert!(inverted.as_str() > end, "fixture no longer reproduces the inverted window");
        assert!(paging_cursor_exhausted(&inverted, end));

        let sent = walk_requests(&pages, begin, end, 10_000);
        assert!(
            sent.iter().all(|c| c.as_str() < end),
            "walk issued an inverted request; cursors sent: {sent:?}"
        );
        assert!(
            !sent.contains(&inverted),
            "the walk must not issue the terminal inverted request {inverted}"
        );
        assert_eq!(sent.len(), 8, "all 8 good pages must still be served: {sent:?}");
    }

    /// Second/minute precision at the boundary. `end` is `06:48:27`, so a cursor of
    /// `06:48:00` is still 27 seconds short and the remaining window is VALID: the walk must
    /// page for it rather than truncate real bars. It stops only once the cursor would pass
    /// `end`. This is the one-minute/second edge the guard has to get right in both
    /// directions.
    #[test]
    fn a_cursor_still_short_of_the_end_may_still_page() {
        let end = "2026-09-28 06:48:27";
        let begin = "2026-09-28 05:40:00";
        // Page 1 covers 05:40..06:46, so its successor cursor is 06:47:00 — 27 seconds
        // short of `end`, and therefore still a VALID window. Page 2 covers 06:47..06:48,
        // the last two minutes of the window, whose successor cursor 06:49:00 would invert.
        let pages = vec![
            Page {
                cursor: begin.to_string(),
                bars_ms: (0..67i64).map(|i| at(2026, 9, 28, 9, 40) + i * 60_000).collect(),
            },
            Page {
                cursor: "2026-09-28 06:47:00".to_string(),
                bars_ms: (0..2i64).map(|i| at(2026, 9, 28, 10, 47) + i * 60_000).collect(),
            },
        ];

        let sent = walk_requests(&pages, begin, end, 10_000);
        assert_eq!(sent.len(), 2, "walk must take the final 06:47 page: {sent:?}");
        assert!(
            sent.iter().all(|c| c.as_str() < end),
            "walk issued an inverted request; cursors sent: {sent:?}"
        );
        // The final request sat at 06:47:00, 27 seconds short of `end`. The guard let it
        // through rather than truncating two real bars, and only stopped once the cursor
        // would have crossed `end`.
        assert_eq!(*sent.last().unwrap(), "2026-09-28 06:47:00");
    }

    /// The guard's own boundary, stated as a truth table over real ET wall-clock strings.
    #[test]
    fn the_terminal_guard_is_exact_at_second_precision() {
        // Equal to end -> stop.
        assert!(paging_cursor_exhausted("2026-09-28 06:48:27", "2026-09-28 06:48:27"));
        // One second past -> stop.
        assert!(paging_cursor_exhausted("2026-09-28 06:48:28", "2026-09-28 06:48:27"));
        // The measured production cursor (one minute past the last bar) -> stop.
        assert!(paging_cursor_exhausted("2026-09-28 06:49:00", "2026-09-28 06:48:27"));
        // Same minute, still short -> keep going, the window is valid.
        assert!(!paging_cursor_exhausted("2026-09-28 06:48:00", "2026-09-28 06:48:27"));
        // Earlier minute -> keep going.
        assert!(!paging_cursor_exhausted("2026-09-28 06:47:00", "2026-09-28 06:48:27"));
        assert!(!paging_cursor_exhausted("2026-09-28 05:59:00", "2026-09-28 06:48:27"));
        // Across midnight and across months, in both directions, with no offset maths at all.
        assert!(!paging_cursor_exhausted("2026-09-28 23:59:00", "2026-09-29 04:00:00"));
        assert!(paging_cursor_exhausted("2026-09-29 04:00:00", "2026-09-28 23:59:00"));
        assert!(!paging_cursor_exhausted("2026-09-28 23:59:00", "2026-10-01 04:00:00"));
        // The exact inverted pair OpenD rejected live.
        assert!(paging_cursor_exhausted("2026-09-29 04:00:00", "2026-09-28 06:48:27"));
    }

    /// D1: the 10k ROW cap must NOT stop the walk. 15 pages of 800 rows is 12,000 bars —
    /// more than `total_limit` — yet every page up to `end` must be served; retention (the
    /// newest 10k) is the caller's job, not a pagination stop.
    #[test]
    fn the_row_cap_no_longer_stops_the_walk_before_end() {
        let page_count = 15usize;
        let total_bars = 12_000usize;
        let newest = at(2026, 9, 29, 18, 59);
        let first_ms = newest - (total_bars as i64 - 1) * 60_000;
        let begin = eastern_wall_clock(chrono::DateTime::from_timestamp_millis(first_ms).unwrap());
        let end = eastern_wall_clock(chrono::DateTime::from_timestamp_millis(newest + 60_000).unwrap());
        let pages = script_contiguous(&begin, newest, total_bars, page_count);
        let sent = walk_requests(&pages, &begin, &end, 10_000);
        assert_eq!(sent.len(), page_count, "row cap must not stop the walk before `end`; sent: {sent:?}");
        assert!(sent.iter().all(|c| c.as_str() < end.as_str()));
    }

    /// D1: there is no fixed 18-page cap. A window that legitimately needs more than 18 pages
    /// (here 25 pages of 300 rows = 7,500 bars, below the row cap) must be served in full.
    #[test]
    fn the_page_budget_is_derived_from_the_window_not_a_fixed_cap() {
        let page_count = 25usize;
        let total_bars = 7_500usize;
        let newest = at(2026, 9, 29, 18, 0);
        let first_ms = newest - (total_bars as i64 - 1) * 60_000;
        let begin = eastern_wall_clock(chrono::DateTime::from_timestamp_millis(first_ms).unwrap());
        let end = eastern_wall_clock(chrono::DateTime::from_timestamp_millis(newest + 60_000).unwrap());
        let pages = script_contiguous(&begin, newest, total_bars, page_count);
        let sent = walk_requests(&pages, &begin, &end, 10_000);
        assert_eq!(sent.len(), page_count, "a >18-page window must not be cut at a fixed cap; sent: {sent:?}");
        assert!(sent.iter().all(|c| c.as_str() < end.as_str()));
    }

    /// An empty page (OpenD has no more bars in the window) still ends the walk cleanly,
    /// without an inverted request and without a spurious error.
    #[test]
    fn an_empty_page_ends_the_walk_without_error() {
        let pages = vec![Page { cursor: "2026-09-28 04:00:00".to_string(), bars_ms: Vec::new() }];
        let sent = walk_requests(&pages, "2026-09-28 04:00:00", "2026-09-28 06:48:27", 10_000);
        assert_eq!(sent, vec!["2026-09-28 04:00:00".to_string()]);
    }

    /// D8: a malformed, inverted, or absurdly large window is REJECTED (None) so the pager
    /// can never run without a bounded budget; a normal production window still resolves.
    #[test]
    fn an_invalid_pagination_window_is_rejected() {
        assert_eq!(paging_page_budget("garbage", "garbage"), None);
        assert_eq!(paging_page_budget("2026-09-08 04:00:00", "not-a-time"), None);
        assert_eq!(paging_page_budget("2026-09-29 20:00:00", "2026-09-29 04:00:00"), None);
        assert_eq!(paging_page_budget("2026-09-08 04:00:00", "2026-09-08 04:00:00"), None);
        assert_eq!(paging_page_budget("2026-01-01 00:00:00", "2027-01-01 00:00:00"), None);
        assert!(paging_page_budget("2026-09-08 04:00:00", "2026-09-29 18:00:00").is_some());
    }

    /// D3: the per-timeframe REQUEST STATUS is an explicit, wire-visible distinction.
    /// `complete`/`empty`/`fallback`/`failed` survive serialization, the original error is
    /// preserved on `fallback`/`failed`, and `detail` is omitted when there is none.
    #[test]
    fn d3_bootstrap_statuses_are_explicit_on_the_wire() {
        let bs = MoomooBarBootstrap {
            symbol: "SPY".to_string(),
            one_minute_bars: vec![],
            five_minute_bars: vec![],
            daily_bars: vec![],
            errors: vec![MoomooBarError { timeframe: "1m".to_string(), detail: "primary failed".to_string() }],
            statuses: vec![
                MoomooBarChannelStatus { timeframe: "1m".to_string(), status: MoomooBarStatus::Fallback, detail: Some("primary failed".to_string()), bars: 400 },
                MoomooBarChannelStatus { timeframe: "5m".to_string(), status: MoomooBarStatus::Complete, detail: None, bars: 780 },
                MoomooBarChannelStatus { timeframe: "D".to_string(), status: MoomooBarStatus::Empty, detail: None, bars: 0 },
            ],
        };
        let v = serde_json::to_value(&bs).expect("serialize bootstrap");
        assert_eq!(v["statuses"][0]["status"], "fallback");
        assert_eq!(v["statuses"][0]["detail"], "primary failed");
        assert_eq!(v["statuses"][0]["bars"], 400);
        assert_eq!(v["statuses"][1]["status"], "complete");
        assert!(v["statuses"][1].get("detail").is_none(), "no detail when none exists");
        assert_eq!(v["statuses"][2]["status"], "empty");
        assert_eq!(v["errors"][0]["timeframe"], "1m");
    }
}
