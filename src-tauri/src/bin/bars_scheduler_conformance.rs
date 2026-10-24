//! Standalone runner for the Webull bars-scheduler conformance checks.
//!
//! WHY A SEPARATE BINARY
//!
//! `cargo test --lib` for this crate cannot execute on the current Windows machine: the
//! tauri-linked test binary aborts with `0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND` before any
//! test runs. Rather than accept an unverified scheduler - which is exactly the class of
//! change that must not ship on a "looks right" basis - the scheduler's conformance checks
//! are exposed as plain async functions and executed for real here, from a binary that links
//! only tokio and std.
//!
//! The module is included by PATH, so there is ONE implementation of every assertion. This
//! runner and `cargo test` cannot disagree.
//!
//! Run:  cargo run --bin bars_scheduler_conformance
//! Exit: 0 = every check passed, 1 = at least one failed.

#[path = "../webull/bars_scheduler.rs"]
mod bars_scheduler;

use bars_scheduler::conformance;
use futures_util::future::BoxFuture;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut failures: Vec<String> = Vec::new();

    for (name, outcome) in conformance::sync_checks() {
        match outcome {
            Ok(()) => println!("[PASS] {name}"),
            Err(reason) => {
                println!("[FAIL] {name}: {reason}");
                failures.push(name.to_string());
            }
        }
    }

    for (name, check) in conformance::async_checks() {
        // Each check runs on its own task so a failed assertion surfaces as a JoinError
        // panic instead of aborting the whole run.
        let boxed: BoxFuture<'static, ()> = check;
        match tokio::spawn(boxed).await {
            Ok(()) => println!("[PASS] {name}"),
            Err(join_error) if join_error.is_panic() => {
                println!("[FAIL] {name}: assertion panicked");
                failures.push(name.to_string());
            }
            Err(join_error) => {
                println!("[FAIL] {name}: {join_error}");
                failures.push(name.to_string());
            }
        }
    }

    println!();
    if failures.is_empty() {
        println!("BARS SCHEDULER CONFORMANCE: ALL CHECKS PASSED");
    } else {
        println!(
            "BARS SCHEDULER CONFORMANCE: {} FAILED -> {}",
            failures.len(),
            failures.join(", ")
        );
        std::process::exit(1);
    }
}