//! Standalone runner for the Moomoo T&S execution-integrity conformance checks.
//!
//! WHY A SEPARATE BINARY
//!
//! `cargo test --lib` for this crate cannot execute on the current Windows machine: the
//! tauri-linked test binary aborts with `0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND` before any test
//! runs. An execution gate that has never actually been executed is not verified — and this is
//! precisely the class of change (admitting vs rejecting a tape print) that must not ship on a
//! "looks right" basis.
//!
//! The checks live in `moomoo::client::ticker_conformance`, which is a normal module, and the
//! crate's `#[cfg(test)]` module calls the SAME functions. ONE implementation, two runners: the
//! binary and `cargo test` cannot drift apart.
//!
//! Run:  cargo run --bin ticker_conformance
//! Exit: 0 = every check passed, 1 = at least one failed.

use tauri_app_lib::moomoo::client::ticker_conformance;

fn main() {
    let mut failures: Vec<&'static str> = Vec::new();

    for (name, check) in ticker_conformance::checks() {
        // A panic must not abort the whole run, so each check is isolated.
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
        println!("TICKER EXECUTION CONFORMANCE: ALL CHECKS PASSED");
    } else {
        println!(
            "TICKER EXECUTION CONFORMANCE: {} FAILED -> {}",
            failures.len(),
            failures.join(", ")
        );
        std::process::exit(1);
    }
}
