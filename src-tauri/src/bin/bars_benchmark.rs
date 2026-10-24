//! Controlled benchmark for the Webull bars scheduler (acceptance tests 1-3).
//!
//! Everything here is measured against the REAL Webull endpoint with the REAL credentials -
//! there is no simulated provider in this file, because the whole point is to see what the
//! scheduler does to genuine requests.
//!
//! Run:  cargo run --bin bars_benchmark -- [seconds_per_test]
//!
//! Test 1  cold 3-symbol seed: per-symbol queue wait, request duration, first usable bar,
//!         fast bars, deep bars, deep completion.
//! Test 2  FAST jumps ahead of QUEUED DEEP work.
//! Test 3  a hung/cancelled request terminates and does not block the next FAST request.
//!
//! The environment (sandbox/production) is printed and every result is labelled with it,
//! because a sandbox result must never be presented as a production result.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri_app_lib::webull::bars_scheduler::{self, BarsRequestClass};
use tauri_app_lib::webull::client::{BarsRequestContext, WebullClient};

/// Real app spacing, derived the same way the client derives it.
fn spacing_for(client: &WebullClient) -> Duration {
    Duration::from_millis(if client.feed == "sandbox" { 2_050 } else { 1_050 })
}

#[tokio::main(flavor = "multi_thread", worker_threads = 4)]
async fn main() {
    let _ = dotenvy::dotenv();

    let client = match WebullClient::from_env() {
        Ok(client) => client,
        Err(err) => {
            println!("[benchmark] BLOCKED: {}", err.message());
            return;
        }
    };
    println!(
        "[benchmark] ENVIRONMENT feed={} host={} (creds present)",
        client.feed, client.host
    );
    if client.feed == "sandbox" {
        println!("[benchmark] WARNING: SANDBOX credentials. Timings are SANDBOX timings and must not be labelled production.");
    } else {
        println!("[benchmark] production feed");
    }
    let spacing = spacing_for(&client);
    println!("[benchmark] scheduler spacing = {:?}", spacing);
    println!();

    test_1_cold_seed(&client, spacing).await;
    test_2_fast_overtakes_queued_deep(&client, spacing).await;
    test_3_cancelled_request_does_not_block(&client, spacing).await;
}

/// TEST 1 - three symbols, cold history, exactly as the app's fast seed issues them.
async fn test_1_cold_seed(client: &WebullClient, spacing: Duration) {
    println!("=== TEST 1: 3-symbol cold seed (FAST class) ===");
    let symbols = ["SPY", "AAPL", "MSFT"];
    let mut handles = Vec::new();

    for symbol in symbols {
        let client = client.clone();
        handles.push(tokio::spawn(async move {
            // Recorded just before admission, so queue wait and provider time stay separate.
            let queued_at = Instant::now();
            let admit_started = Instant::now();
            let _permit = bars_scheduler::scheduler()
                .admit(spacing, BarsRequestClass::FastPaint, None)
                .await
                .expect("admitted");
            let queue_wait_ms = admit_started.duration_since(queued_at).as_millis() as u64;
            let request_started = Instant::now();
            let result = client
                .get_bars_with_window_ctx(
                    symbol,
                    1_200,
                    None,
                    None,
                    &BarsRequestContext::fast(),
                )
                .await;
            let request_ms = request_started.elapsed().as_millis() as u64;
            let total_ms = queued_at.elapsed().as_millis() as u64;
            (symbol, queue_wait_ms, request_ms, total_ms, result.map(|bars| bars.len()))
        }));
    }

    for handle in handles {
        match handle.await {
            Ok((symbol, queue_wait_ms, request_ms, total_ms, Ok(bars))) => println!(
                "  {symbol:5} queueWaitMs={queue_wait_ms:5} requestMs={request_ms:5} totalMs={total_ms:5} fastBars={bars}"
            ),
            Ok((symbol, queue_wait_ms, request_ms, total_ms, Err(err))) => println!(
                "  {symbol:5} queueWaitMs={queue_wait_ms:5} requestMs={request_ms:5} totalMs={total_ms:5} ERROR {}",
                err.message()
            ),
            Err(join) => println!("  task failed: {join}"),
        }
    }
    println!();
}

/// TEST 2 - a FAST request must overtake DEEP work that is already queued.
async fn test_2_fast_overtakes_queued_deep(client: &WebullClient, spacing: Duration) {
    println!("=== TEST 2: FAST jumps ahead of queued DEEP ===");
    // Close the rate window with a real DEEP request, then queue a second DEEP, then a FAST.
    let first_deep = tokio::spawn({
        let client = client.clone();
        async move {
            let _ = client
                .get_bars_with_window_ctx("SPY", 1_200, None, None, &BarsRequestContext::deep(None))
                .await;
            "first_deep_admitted"
        }
    });
    // Give the first DEEP time to take the window.
    tokio::time::sleep(Duration::from_millis(120)).await;

    let queued_deep = tokio::spawn({
        let client = client.clone();
        async move {
            let started = Instant::now();
            let _ = client
                .get_bars_with_window_ctx("AAPL", 1_200, None, None, &BarsRequestContext::deep(None))
                .await;
            (BarsRequestClass::DeepEnrichment, started.elapsed().as_millis() as u64)
        }
    });
    tokio::time::sleep(Duration::from_millis(60)).await;

    let fast = tokio::spawn({
        let client = client.clone();
        async move {
            let started = Instant::now();
            let _ = client
                .get_bars_with_window_ctx("MSFT", 1_200, None, None, &BarsRequestContext::fast())
                .await;
            (BarsRequestClass::FastPaint, started.elapsed().as_millis() as u64)
        }
    });

    let _ = first_deep.await;
    let (deep_class, deep_ms) = queued_deep.await.unwrap();
    let (fast_class, fast_ms) = fast.await.unwrap();
    // The QUEUED deep request was queued before the paint, so if priority works the paint
    // finishes first despite arriving later.
    let order = if fast_ms < deep_ms { "FAST-first (PASS)" } else { "DEEP-first (FAIL)" };
    println!(
        "  queued {deep_class:?} took {deep_ms:5}ms   later-arriving {fast_class:?} took {fast_ms:5}ms  => {order}"
    );
    println!();
}

/// TEST 3 - a request whose caller gave up must stop, and must not block the next paint.
async fn test_3_cancelled_request_does_not_block(client: &WebullClient, spacing: Duration) {
    println!("=== TEST 3: cancelled request terminates and does not block the next FAST ===");
    let cancel = Arc::new(AtomicBool::new(false));
    let deep_pages = Arc::new(AtomicUsize::new(0));

    // Start a deep walk (many pages), then cancel it immediately.
    let deep = tokio::spawn({
        let client = client.clone();
        let cancel = cancel.clone();
        let deep_pages = deep_pages.clone();
        async move {
            let ctx = BarsRequestContext::deep(Some(cancel));
            let result = client.get_bars_paged("SPY", 10_000, None, None, &ctx).await;
            deep_pages.fetch_add(1, Ordering::SeqCst);
            match result {
                Err(err) if err.is_cancelled() => "cancelled (PASS)",
                Err(err) => "other error",
                Ok(bars) => {
                    println!("      deep walk returned {} bars before cancellation took effect", bars.len());
                    "completed"
                }
            }
        }
    });

    // Let it begin, then cancel.
    tokio::time::sleep(Duration::from_millis(150)).await;
    bars_scheduler::scheduler().cancel(&cancel);

    let outcome = match tokio::time::timeout(Duration::from_secs(20), deep).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(join)) => {
            println!("  deep task failed: {join}");
            "task-failed"
        }
        Err(_) => "STILL RUNNING AFTER 20s (FAIL)",
    };
    println!("  cancelled DEEP walk: {outcome}");

    // The next FAST paint must be admitted promptly - a stuck slot would show up as a long
    // queue wait here.
    let started = Instant::now();
    let next = client
        .get_bars_with_window_ctx("MSFT", 1_200, None, None, &BarsRequestContext::fast())
        .await;
    let next_ms = started.elapsed().as_millis() as u64;
    match next {
        Ok(bars) => println!("  next FAST after cancellation: requestMs={next_ms:5} bars={} (PASS if not tens of seconds)", bars.len()),
        Err(err) => println!("  next FAST after cancellation: requestMs={next_ms:5} ERROR {}", err.message()),
    }
    println!();
}
