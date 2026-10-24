import {
  calculateVolumeConfirmation,
  confirmationSettings,
} from '../src/components/charts/volumeConfirmation';
import {
  baselineBars,
  CLASSIFIER_WARMUP_BARS,
  REGULAR_OPEN_ET_MINUTE,
} from '../src/paper/__tests__/fixtures';
import { bar } from '../src/paper/__tests__/fixtures';

const FIRST = REGULAR_OPEN_ET_MINUTE + CLASSIFIER_WARMUP_BARS;
const base = baselineBars(REGULAR_OPEN_ET_MINUTE, CLASSIFIER_WARMUP_BARS);
const bars = [
  ...base,
  ...[594, 595, 596, 597].map((m) => bar(m, { high: 100.6, low: 99.75, close: 99.8, open: 99.8, volume: m >= 596 ? 15000 : 5000 })),
];
const series = calculateVolumeConfirmation(bars, confirmationSettings('1m'));
for (const p of series.points.slice(-8)) {
  console.log(
    p.timestamp,
    'min',
    new Date(p.timestamp).toISOString(),
    'status',
    p.status,
    'samples',
    p.samples,
    'volRatio',
    p.volumeRatio.toFixed(2),
    'climax',
    p.climaxRatio.toFixed(2),
    'churn',
    p.churnRatio.toFixed(2),
    'median',
    p.medianVolume,
    'interesting',
    p.interestingVolume
  );
}
console.log('FIRST', FIRST);
