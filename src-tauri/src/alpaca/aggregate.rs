// Paper Party — Deterministic 5-minute bar aggregation from 1-minute bars.
//
// The streaming `bars` channel emits only 1-minute bars, so the 5m chart is produced by
// aggregating 1m bars with Alpaca's own documented semantics: open = first bar open,
// high = max high, low = min low, close = last bar close, volume / trades = sums, and the
// VWAP is volume-weighted across the bucket. Buckets are aligned to the UTC clock (:00/:05/...),
// matching Alpaca's REST 5Min bars, so streamed and backfilled 5m series line up 1:1.

use super::models::AppBar;

const FIVE_MINUTE_MS: i64 = 300_000;

#[derive(Debug, Clone)]
struct AggBucket {
    symbol: String,
    bucket_start_ms: i64,
    open: f64,
    high: f64,
    low: f64,
    close: f64,
    volume: u64,
    trade_count: u64,
    vwap_numerator: f64,
    vwap_denominator: u64,
}

impl AggBucket {
    fn start(bucket_start_ms: i64, bar: &AppBar) -> Self {
        AggBucket {
            symbol: bar.symbol.clone(),
            bucket_start_ms,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            volume: bar.volume,
            trade_count: bar.trade_count.unwrap_or(0),
            vwap_numerator: bar.vwap.map(|vw| vw * bar.volume as f64).unwrap_or(bar.open * bar.volume as f64),
            vwap_denominator: bar.volume,
        }
    }

    fn merge(&mut self, bar: &AppBar) {
        self.high = self.high.max(bar.high);
        self.low = self.low.min(bar.low);
        self.close = bar.close;
        self.volume = self.volume.saturating_add(bar.volume);
        self.trade_count = self.trade_count.saturating_add(bar.trade_count.unwrap_or(0));
        let weighted = bar
            .vwap
            .map(|vw| vw * bar.volume as f64)
            .unwrap_or(bar.open * bar.volume as f64);
        self.vwap_numerator += weighted;
        self.vwap_denominator = self.vwap_denominator.saturating_add(bar.volume);
    }

    fn finish(self) -> AppBar {
        let vwap = if self.vwap_denominator > 0 {
            Some(self.vwap_numerator / self.vwap_denominator as f64)
        } else {
            None
        };
        AppBar {
            symbol: self.symbol,
            timeframe: "5m".to_string(),
            timestamp: self.bucket_start_ms,
            open: self.open,
            high: self.high,
            low: self.low,
            close: self.close,
            volume: self.volume,
            vwap,
            trade_count: Some(self.trade_count),
        }
    }
}

/// Streaming/rolling 5m aggregator. Feed completed 1m bars in chronological order.
#[derive(Default)]
pub struct Aggregator {
    pending: Option<AggBucket>,
}

impl Aggregator {
    pub fn new() -> Self {
        Aggregator { pending: None }
    }

    /// Feeds one completed 1-minute bar. Returns a completed 5m bar when the previous
    /// bucket closes (a later bucket begins). Purely deterministic on the input stream.
    pub fn feed(&mut self, bar: &AppBar) -> Option<AppBar> {
        let bucket_start = bar.timestamp - bar.timestamp.rem_euclid(FIVE_MINUTE_MS);
        let to_finish = match self.pending.as_ref() {
            Some(p) if p.bucket_start_ms != bucket_start => self.pending.take(),
            _ => None,
        };
        match self.pending.as_mut() {
            Some(p) => p.merge(bar),
            None => self.pending = Some(AggBucket::start(bucket_start, bar)),
        }
        to_finish.map(|p| p.finish())
    }

    /// Finalizes and returns the last partial bucket (call at end of a bootstrap list).
    pub fn finish(&mut self) -> Option<AppBar> {
        self.pending.take().map(|p| p.finish())
    }

    /// Aggregates a chronological list of 1m bars into 5m bars.
    pub fn aggregate_all(bars: &[AppBar]) -> Vec<AppBar> {
        let mut agg = Aggregator::new();
        let mut out: Vec<AppBar> = Vec::new();
        for bar in bars {
            if bar.timeframe == "1m" {
                if let Some(completed) = agg.feed(bar) {
                    out.push(completed);
                }
            }
        }
        if let Some(last) = agg.finish() {
            out.push(last);
        }
        out
    }
}

/// Helper root function used by tests in sibling modules.
pub fn five_minute_bars_from_one_minute(bars: &[AppBar]) -> Vec<AppBar> {
    Aggregator::aggregate_all(bars)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar1m(timestamp: i64, open: f64, high: f64, low: f64, close: f64, volume: u64, vwap: f64, n: u64) -> AppBar {
        AppBar {
            symbol: "TEST".into(),
            timeframe: "1m".into(),
            timestamp,
            open,
            high,
            low,
            close,
            volume,
            vwap: Some(vwap),
            trade_count: Some(n),
        }
    }

    #[test]
    fn aggregates_exact_five_minute_bucket() {
        // Bucket [14:30, 14:35) UTC + one more minute in [14:35, 14:40).
        let mut bars = vec![
            bar1m(1721824200000, 100.0, 102.0, 99.0, 101.0, 1000, 100.5, 10),
            bar1m(1721824260000, 101.0, 104.0, 100.5, 103.0, 500, 102.0, 5),
            bar1m(1721824320000, 103.0, 103.5, 102.0, 102.5, 800, 102.8, 8),
            bar1m(1721824380000, 102.5, 105.0, 102.0, 104.0, 700, 103.6, 7),
            bar1m(1721824440000, 104.0, 106.0, 103.0, 105.0, 900, 104.5, 9),
            bar1m(1721824500000, 105.0, 107.0, 104.5, 106.5, 1100, 105.8, 11),
        ];
        // 14:30Z = 1721824200000; 14:35Z = 1721824500000.
        let five = five_minute_bars_from_one_minute(&bars);
        assert_eq!(five.len(), 2);
        let first = &five[0];
        assert_eq!(first.timestamp, 1721824200000);
        assert_eq!(first.timeframe, "5m");
        assert_eq!(first.open, 100.0);
        assert_eq!(first.high, 106.0);
        assert_eq!(first.low, 99.0);
        assert_eq!(first.close, 105.0);
        assert_eq!(first.volume, 1000 + 500 + 800 + 700 + 900);
        assert_eq!(first.trade_count, Some(10 + 5 + 8 + 7 + 9));
        let expected_vwap = (100.5 * 1000.0 + 102.0 * 500.0 + 102.8 * 800.0 + 103.6 * 700.0 + 104.5 * 900.0)
            / (1000.0 + 500.0 + 800.0 + 700.0 + 900.0);
        assert!((first.vwap.unwrap() - expected_vwap).abs() < 1e-9);
        let second = &five[1];
        assert_eq!(second.timestamp, 1721824500000);
        assert_eq!(second.open, 105.0);
        assert_eq!(second.close, 106.5);
        let _ = &mut bars;
    }

    #[test]
    fn gaps_in_minutes_do_not_fabricate_bars() {
        // Only one bar per bucket: no imaginary intermediary bars.
        let bars = vec![
            bar1m(1721824200000, 100.0, 101.0, 99.0, 100.5, 100, 100.2, 2),
            bar1m(1721824500000, 105.0, 106.0, 104.0, 105.5, 200, 105.0, 3),
        ];
        let five = five_minute_bars_from_one_minute(&bars);
        assert_eq!(five.len(), 2);
        assert_eq!(five[0].volume, 100);
        assert_eq!(five[1].volume, 200);
    }

    #[test]
    fn streaming_aggregator_flushes_on_bucket_transition() {
        let mut agg = Aggregator::new();
        assert!(agg.feed(&bar1m(1721824200000, 100.0, 101.0, 99.0, 100.0, 10, 100.0, 1)).is_none());
        let flushed = agg.feed(&bar1m(1721824500000, 200.0, 201.0, 199.0, 200.0, 20, 200.0, 1));
        let flushed = flushed.expect("bucket closed on transition");
        assert_eq!(flushed.timestamp, 1721824200000);
        assert_eq!(flushed.volume, 10);
        assert_eq!(flushed.close, 100.0);
        assert!(agg.finish().is_some());
        assert!(agg.finish().is_none());
    }

    #[test]
    fn ignores_non_one_minute_bars() {
        let daily = AppBar {
            symbol: "TEST".into(),
            timeframe: "D".into(),
            timestamp: 1721824200000,
            open: 1.0, high: 2.0, low: 0.5, close: 1.5, volume: 100,
            vwap: Some(1.2), trade_count: Some(10),
        };
        assert!(five_minute_bars_from_one_minute(&[daily]).is_empty());
    }
}