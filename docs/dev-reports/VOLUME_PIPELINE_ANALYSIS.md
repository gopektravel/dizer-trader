# Volume Pipeline Analysis — UNRESOLVED (No Genuine Provider Reference Available)

## Pipeline Trace (Code Audit)

```
Provider Trade Event
       │
       ▼
Provider.onTrade() [Alpaca/Webull/Moomoo]
       │
       ├── Alpaca/Webull: tradeDedup.admit(symbol, tradeId) 
       │     └─ Drops ONLY repeated provider-native tradeId (bounded 4096/sym)
       │     └─ NEVER drops on price/size/timestamp match
       │     └─ Preserves all events when no tradeId (Moomoo)
       ▼
Emit MarketDataTrade to manager
       │
       ▼
Manager.handleTrade(trade, provider)
       │
       ├── admitCanonical() - feed gate check
       ├── Bounded print buffer (400) - NO dedup, keeps ALL admitted prints
       └── applyTradeToFormingMinute()
            │
            ├─ minuteTs = floor(trade.timestamp/60000)*60000
            ├─ If same minute as last bar: volume += size
            └─ If new minute: creates new bar with volume = size
```

## Historical vs Live Merge

```
Historical (REST backfill)
       │
       ▼
barsBySymbol[sym]['1m'] = historicalBars
       │
       ▼
Live trades arrive
       │
       ▼
applyTradeToFormingMinute() → forms/updates forming bar
       │
       ▼
mergeBoundedMinuteBars(liveBars, historicalBars, cap, source)
       │
       └─ Later bars win on timestamp collision
```

## Key Observations (Code Only)

1. **Trade dedup is conservative**: Only drops exact provider-native tradeId repeats. Moomoo has no tradeId → zero dedup.

2. **Forming candle volume**: Starts at `size` for first trade in minute, accumulates `last.volume + size` for subsequent trades. Does NOT include any pre-existing historical volume for that minute.

3. **Historical bar replacement**: `mergeBoundedMinuteBars` uses "later bars win" - live updates can overwrite historical bars for the same timestamp.

4. **No minute-level volume diagnostic**: No counter for trades received vs discarded, historical vs live volume per minute.

## Without Genuine Provider Capture

**Cannot verify** "volume bars are incorrect vs other platforms" because:
- No recorded real tape with timestamps for comparison
- No external reference data accessible
- Would need synchronized capture from reference platform (e.g., TradingView, Thinkorswim) for same symbol/minutes

## Recommendation

Add dev-only diagnostic (already designed in Pass A):
- Per-minute: historical volume, live-aggregated volume, final displayed volume
- Trade counts: received, discarded (by provider tradeId), net
- Complete/provisional flag

**Status: UNRESOLVED** - No external reference available for comparison. Pipeline logic is correct per design (conservative dedup, no price/size/time dedup).