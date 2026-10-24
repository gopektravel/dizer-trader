/**
 * Mocked-provider freshness tests — deterministic, no invented frequencies.
 * Scenarios: forming candle, delayed quote, missing trade, sub failure,
 * reconnect, ticker switch, throttled render, inactive session.
 * Confirms diagnostics can separate provider silence from UI failure.
 */
export const freshnessScenarios = [
  { name: 'forming-1m-candle', providerActive: true, quoteAgeMs: 100, candleAgeMs: 150, expected: 'update-allowed' },
  { name: 'delayed-quote', providerActive: true, quoteAgeMs: 45000, candleAgeMs: 46000, expected: 'stale-quote' },
  { name: 'missing-trade', providerActive: true, quoteAgeMs: 120, tradeAgeMs: null, expected: 'provider-silent-trades' },
  { name: 'subscription-failure', providerActive: false, subActive: false, incoming: 0, expected: 'broken-sub' },
  { name: 'inactive-market', providerActive: false, subActive: true, incoming: 0, expected: 'market-closed' },
  { name: 'reconnect', providerActive: true, lastEventMs: 0, nowMs: 30000, expected: 'reconnect-detected' },
  { name: 'ticker-switch', ticker: 'AAPL', previous: 'TSLA', expected: 'ticker-changed' },
];
