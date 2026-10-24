// Paper Party — Webull Market Data backend module.
//
// Webull is wired in as a MARKET DATA provider only (Level 1 backup + Time & Sales). It
// never places, cancels, modifies, or flattens orders — execution remains the broker's job.
// Every authenticated Webull call happens here in the Rust backend; credentials never
// appear in the frontend.
//
// Transports:
//   * Signed HTTPS (HMAC-SHA1) — snapshot, intraday bars, streaming subscription control.
//   * MQTT 3.1.1 over TLS     — real-time snapshot / quote / tick pushes.

pub mod bars_scheduler;
pub mod client;
pub mod commands;
pub mod crypto;
pub mod models;
pub mod protocol;
