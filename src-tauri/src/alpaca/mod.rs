// Paper Party — Alpaca Market Data backend module.
//
// Alpaca is wired in as a MARKET DATA provider only. It does not place, cancel, modify,
// or flatten orders — execution remains the TradeZero broker's job (read-only in this
// milestone). Every authenticated Alpaca call happens here in the Rust backend.

pub mod aggregate;
pub mod client;
pub mod commands;
pub mod models;
pub mod stream;