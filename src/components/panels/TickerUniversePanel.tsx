/**
 * Paper Party — Ticker Universe Panel (legacy module path)
 *
 * This module is a compatibility shim. The watchlist surface now lives in
 * `./RadarPanel` (rendered as RADAR); this path + export name are retained so any older
 * import of `TickerUniversePanel` keeps working without changes. Consumer behavior is
 * identical: click a symbol to select it for the workspace; TRACK / ARM toggles are
 * configuration only; day-range position comes from the real `Level1Quote` fields and
 * key levels stay a read-only summary of the `KeyLevelStore`.
 */

export { RadarPanel as TickerUniversePanel, WatchlistPanel as WatchlistPanelShim } from './RadarPanel';