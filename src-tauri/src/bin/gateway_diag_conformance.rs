//! Standalone runner for the D19 OpenD gateway-provenance conformance checks.
//!
//! WHY A SEPARATE BINARY
//!
//! `cargo test --lib` cannot execute on this machine: the tauri-linked test binary aborts with
//! `0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND` before any test runs. Gateway instrumentation that has
//! never actually executed is not instrumentation anyone can rely on when a live session starts
//! misbehaving — which is the entire situation D19 exists to diagnose.
//!
//! The checks live in `moomoo::gateway_diag::conformance`, a normal (non-`#[cfg(test)]`) module,
//! and the crate's `#[cfg(test)]` wrappers call the SAME functions. One implementation, two
//! runners, so they cannot disagree.
//!
//! Run:  cargo run --bin gateway_diag_conformance
//! Exit: 0 = every check passed, 1 = at least one failed.

use tauri_app_lib::moomoo::gateway_diag::conformance;

fn main() {
    let mut failures: Vec<&'static str> = Vec::new();

    for (name, check) in conformance::checks() {
        // Each check is isolated so one panic does not abort the whole run.
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(check));
        match outcome {
            Ok(()) => println!("[PASS] {name}"),
            Err(_) => {
                println!("[FAIL] {name}: assertion panicked");
                failures.push(name);
            }
        }
    }

    println!();
    if failures.is_empty() {
        println!("D19 GATEWAY PROVENANCE CONFORMANCE: ALL CHECKS PASSED");
    } else {
        println!(
            "D19 GATEWAY PROVENANCE CONFORMANCE: {} FAILED -> {}",
            failures.len(),
            failures.join(", ")
        );
        std::process::exit(1);
    }
}