pub mod client;
pub mod commands;
// D19 — OpenD gateway provenance + failure-correlation instrumentation. Deliberately free of
// Tauri/Tokio so its conformance checks can be executed for real by a standalone binary on a
// machine whose `cargo test --lib` cannot launch.
pub mod gateway_diag;
pub mod models;
pub mod opend;
pub mod protocol;

#[cfg(test)]
mod live_opend;