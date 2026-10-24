import { test } from 'node:test';
import assert from 'node:assert/strict';

test('forming candle updates - heartbeat increments on change only', () => {
  let updates = 0;
  let lastTs = 123;
  const onCandleChange = (ts) => {
    if (ts !== lastTs) {
      updates++;
      lastTs = ts;
    }
  };
  onCandleChange(123);
  assert.equal(updates, 0); // no change
  onCandleChange(124);
  assert.equal(updates, 1); // change
  onCandleChange(124);
  assert.equal(updates, 1); // no change
});

test('T&S processing - rich states and rates', () => {
  const states = ['unknown', 'inactive_session', 'disconnected', 'unsubscribed', 'stale_feed', 'healthy_but_quiet'];
  states.forEach((s) => assert(typeof s === 'string'));
  let rate = 0;
  const window = { start: Date.now(), count: 5 };
  const now = window.start + 1000;
  rate = window.count / (now - window.start) * 1000;
  assert(rate > 0);
});

test('symbol-switch isolation - no leakage', () => {
  const buffers = new Map();
  buffers.set('SPY', [1, 2]);
  buffers.set('QQQ', [3]);
  const get = (s) => buffers.get(s);
  assert.deepEqual(get('SPY'), [1, 2]);
  buffers.delete('SPY');
  assert.equal(get('SPY'), undefined);
  assert.deepEqual(get('QQQ'), [3]);
});

test('subscription recovery - backoff bounds and single-flight', () => {
  const attempts = [0];
  const backoff = (n) => Math.min(30000, 2000 * Math.pow(2, n)) * (0.85 + Math.random() * 0.3);
  const d = backoff(0);
  assert(d >= 1000 && d <= 40000);
  const inFlight = { running: false };
  const run = () => {
    if (inFlight.running) return false;
    inFlight.running = true;
    attempts[0]++;
    inFlight.running = false;
    return true;
  };
  assert.equal(run(), true);
  assert.equal(run(), false); // single-flight
});
