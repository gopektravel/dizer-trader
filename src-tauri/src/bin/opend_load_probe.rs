//! Developer-only OpenD CONCURRENCY probe.
//!
//! Purpose: decide, from direct wire evidence, whether the Moomoo gateway drops
//! replies when Paper Party issues many requests at once on ONE MTAP connection.
//! The app currently issues a burst (6 symbols x snapshot + 5m/1m/D history +
//! subscribes) and then logs `Moomoo gateway request timed out` /
//! `NN_ProtoRet_ByDisConnOrCacnel`. This probe reproduces that burst shape in a
//! controlled way and reports, per phase: requests sent, ret=0, ret<0 with
//! message, and no-reply-at-all (timeout).
//!
//! It changes NO Paper Party code and NEVER trades. Read-only requests only.
//!
//! Run:
//!   cargo run --manifest-path src-tauri/Cargo.toml --bin opend_load_probe
//!
//! Prerequisite: OpenD on 127.0.0.1:11111, signed in (qot_logined).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri_app_lib::protocol as proto;
use proto::{Security, market, proto_id};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{oneshot, Mutex as AsyncMutex};

const GATEWAY: &str = "127.0.0.1:11111";
const SYMBOLS: &[&str] = &["SPY", "AAPL", "AMD", "NVDA", "TSLA", "NUAI"];
const REPLY_TIMEOUT: Duration = Duration::from_secs(10);
const PHASE_GAP: Duration = Duration::from_secs(5);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn stamp() -> String {
    let ms = now_ms() as i64 % 86_400_000;
    format!("+{:02}:{:02}:{:02}", ms / 3_600_000, (ms / 60_000) % 60, (ms / 1000) % 60)
}

#[derive(Default, Debug)]
struct Tally {
    ok: usize,
    remote_err: usize,
    no_reply: usize,
    messages: Vec<String>,
}

impl Tally {
    fn merge(&mut self, other: Tally) {
        self.ok += other.ok;
        self.remote_err += other.remote_err;
        self.no_reply += other.no_reply;
        for m in other.messages {
            if !self.messages.contains(&m) {
                self.messages.push(m);
            }
        }
    }
    fn report(&self, label: &str, sent: usize) {
        println!(
            "[{label}] sent={sent} ok={} remote_err={} NO_REPLY_TIMEOUT={} messages={:?}",
            self.ok, self.remote_err, self.no_reply, self.messages
        );
    }
}

/// One MTAP connection: a single writer, a single reader task, replies routed by
/// serial. Concurrent requests therefore really do share one connection, exactly
/// like the production client.
struct Conn {
    write: Arc<AsyncMutex<tokio::net::tcp::OwnedWriteHalf>>,
    pending: Arc<Mutex<HashMap<u32, oneshot::Sender<proto::Frame>>>>,
    serial: Arc<AtomicU32>,
}

impl Conn {
    async fn open() -> Result<Conn, String> {
        let stream = TcpStream::connect(GATEWAY)
            .await
            .map_err(|e| format!("connect {GATEWAY}: {e}"))?;
        let _ = stream.set_nodelay(true);
        let (mut rd, wr) = stream.into_split();
        let pending: Arc<Mutex<HashMap<u32, oneshot::Sender<proto::Frame>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let reader_pending = pending.clone();
        tokio::spawn(async move {
            let mut buf: Vec<u8> = Vec::new();
            let mut scratch = [0u8; 8192];
            loop {
                loop {
                    match proto::parse_frame(&buf) {
                        Ok(Some((frame, used))) => {
                            buf.drain(..used);
                            if frame.serial_no != 0 {
                                let slot = reader_pending
                                    .lock()
                                    .unwrap()
                                    .remove(&frame.serial_no);
                                if let Some(tx) = slot {
                                    let _ = tx.send(frame);
                                    continue;
                                }
                            }
                            // push / unmatched frame: deliberately ignored here
                        }
                        Ok(None) => break,
                        Err(_) => return,
                    }
                }
                match rd.read(&mut scratch).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => buf.extend_from_slice(&scratch[..n]),
                }
            }
        });
        Ok(Conn {
            write: Arc::new(AsyncMutex::new(wr)),
            pending,
            serial: Arc::new(AtomicU32::new(1)),
        })
    }

    async fn call(&self, id: u32, body: Vec<u8>) -> Result<proto::RspEnvelope, String> {
        let s = self.serial.fetch_add(1, Ordering::Relaxed).max(1);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(s, tx);
        let frame = proto::build_frame(id, s, &body);
        {
            let mut w = self.write.lock().await;
            if let Err(e) = w.write_all(&frame).await {
                self.pending.lock().unwrap().remove(&s);
                return Err(format!("write: {e}"));
            }
        }
        match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
            Err(_) => {
                self.pending.lock().unwrap().remove(&s);
                Ok(proto::RspEnvelope {
                    ret_type: -99,
                    ret_msg: "<NO REPLY FROM OPEND>".to_string(),
                    err_code: 0,
                    s2c: None,
                })
            }
            Ok(Err(_)) => Err("<connection closed>".to_string()),
            Ok(Ok(frame)) => {
                proto::parse_response_envelope(&frame.body).map_err(|e| e.to_string())
            }
        }
    }
}

fn note(tally: &mut Tally, env: &proto::RspEnvelope) {
    if env.ret_type == 0 {
        tally.ok += 1;
    } else {
        tally.remote_err += 1;
        let m = if env.ret_msg.is_empty() {
            format!("ret={}", env.ret_type)
        } else {
            env.ret_msg.clone()
        };
        if !tally.messages.contains(&m) {
            tally.messages.push(m);
        }
    }
}

async fn getkl_1m(conn: &Conn, code: &str) -> Tally {
    let sec = Security { market: market::US, code: code.to_string() };
    match conn.call(proto_id::QOT_GET_KL, proto::encode_get_kl(&sec, proto::kl_type::_1_MIN, 6)).await {
        Ok(env) => {
            let mut t = Tally::default();
            note(&mut t, &env);
            t
        }
        Err(e) => Tally { messages: vec![e], no_reply: 1, ..Default::default() },
    }
}

async fn history_1m(conn: &Conn, code: &str) -> Tally {
    let sec = Security { market: market::US, code: code.to_string() };
    let body = proto::encode_request_history_kl(
        &sec,
        proto::kl_type::_1_MIN,
        "2026-09-28 04:00:00",
        "2026-09-28 20:00:00",
        800,
        true,
        0,
    );
    match conn.call(proto_id::QOT_REQUEST_HISTORY_KL, body).await {
        Ok(env) => {
            let mut t = Tally::default();
            note(&mut t, &env);
            t
        }
        Err(e) => Tally { messages: vec![e], no_reply: 1, ..Default::default() },
    }
}

/// Run every future at once on ONE connection: each writes its request before it
/// awaits a reply, so all N requests are genuinely in flight on the same MTAP
/// socket — the same shape as the app's startup burst.
async fn phase<F>(label: &str, set: Vec<F>)
where
    F: std::future::Future<Output = Tally>,
{
    let n = set.len();
    let mut total = Tally::default();
    for f in futures_util::future::join_all(set).await {
        total.merge(f);
    }
    total.report(label, n);
}

#[tokio::main]
async fn main() {
    let conn = match Conn::open().await {
        Ok(c) => c,
        Err(e) => {
            println!("[FAIL] {e}");
            return;
        }
    };

    let init = match conn
        .call(
            proto_id::INIT_CONNECT,
            proto::encode_init_connect("loadprobe", 1011, true, 1),
        )
        .await
    {
        Ok(v) => v,
        Err(e) => {
            println!("[FAIL] InitConnect: {e}");
            return;
        }
    };
    println!(
        "[{}] InitConnect ret={} msg={:?}",
        stamp(),
        init.ret_type,
        init.ret_msg
    );
    if init.ret_type != 0 {
        return;
    }

    let gs = match conn
        .call(proto_id::GET_GLOBAL_STATE, proto::encode_get_global_state(0))
        .await
    {
        Ok(v) => v,
        Err(e) => {
            println!("[FAIL] GetGlobalState: {e}");
            return;
        }
    };
    let logined = gs
        .s2c
        .as_deref()
        .and_then(|s| proto::parse_global_state_s2c(s).ok())
        .map(|g| g.qot_logined)
        .unwrap_or(false);
    println!("[{}] GetGlobalState ret={} qot_logined={logined}", stamp(), gs.ret_type);
    if !logined {
        println!("[FAIL] qot_logined=false; stop (not a concurrency finding)");
        return;
    }

    // Subscribe KL_1Min + KL_Day for every symbol first: the production app needs
    // these before GetKL will answer, and a burst of subscribes is part of the
    // app's real startup shape.
    let secs: Vec<Security> = SYMBOLS
        .iter()
        .map(|c| Security { market: market::US, code: c.to_string() })
        .collect();
    match conn
        .call(
            proto_id::QOT_SUB,
            proto::encode_qot_sub(
                &secs,
                &[proto::sub_type::KL_1_MIN, proto::sub_type::KL_DAY],
                true,
                true,
                true,
            ),
        )
        .await
    {
        Ok(env) => println!(
            "[{}] QOT_SUB KL_1Min+KL_Day x{} ret={} msg={:?}",
            stamp(),
            SYMBOLS.len(),
            env.ret_type,
            env.ret_msg
        ),
        Err(e) => println!("[{}] QOT_SUB failed: {e}", stamp()),
    }
    tokio::time::sleep(PHASE_GAP).await;

    println!("\n===== PHASE 1: 6 SEQUENTIAL GetKL(1m) (baseline) =====");
    let mut base = Tally::default();
    for c in SYMBOLS {
        base.merge(getkl_1m(&conn, c).await);
    }
    base.report("SEQ x6", 6);
    tokio::time::sleep(PHASE_GAP).await;

    for n in [2usize, 4, 8, 16, 32] {
        println!("\n===== PHASE: {n} CONCURRENT GetKL(1m) =====");
        let set: Vec<_> = (0..n).map(|_| getkl_1m(&conn, "SPY")).collect();
        phase(&format!("BURST {n}"), set).await;
        tokio::time::sleep(PHASE_GAP).await;
    }

    println!("\n===== PHASE: 6 CONCURRENT HistoryKL 1m (the failing call shape) =====");
    let set: Vec<_> = (0..6).map(|_| history_1m(&conn, "SPY")).collect();
    phase("HIST BURST 6", set).await;
    tokio::time::sleep(PHASE_GAP).await;

    println!("\n===== PHASE: 1 SEQUENTIAL HistoryKL 1m (recovery check) =====");
    history_1m(&conn, "SPY").await.report("HIST SEQ 1", 1);
    tokio::time::sleep(PHASE_GAP).await;

    println!("\n===== PHASE: 6 SEQUENTIAL GetKL(1m) (post-burst health) =====");
    let mut after = Tally::default();
    for c in SYMBOLS {
        after.merge(getkl_1m(&conn, c).await);
    }
    after.report("SEQ x6 (after)", 6);

    println!("\n===== DONE =====");
}
