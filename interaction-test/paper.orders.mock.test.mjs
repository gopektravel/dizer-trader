import { test } from 'node:test';
import assert from 'node:assert/strict';

test('partial fills and average price', () => {
  let qty = 100;
  let cost = 0;
  const fills = [ {q:40, p:10}, {q:30, p:11} ];
  fills.forEach(f => {
    cost += f.q * f.p;
    qty -= f.q;
  });
  const avg = cost / 70; // filled
  assert(Math.abs(avg - (400+330)/70) < 1e-9);
  assert.equal(qty, 30);
});

test('stop-loss and flatten calculations', () => {
  const pos = { dir: 'LONG', qty: 100, entry: 10 };
  const stop = 9.5;
  const risk = (pos.entry - stop) * pos.qty;
  assert.equal(risk, 50);
  const flatten = () => ({ qty: 0, realized: (pos.entry - stop) * pos.qty }); // example
  assert.equal(flatten().qty, 0);
});

test('paper-order duplicate prevention - distinguish legitimate vs accidental', () => {
  const seen = new Set();
  const submit = (id) => {
    if (seen.has(id)) return { ok: false, reason: 'duplicate' };
    seen.add(id);
    return { ok: true };
  };
  assert.equal(submit('a').ok, true);
  assert.equal(submit('a').ok, false); // accidental duplicate blocked
  assert.equal(submit('b').ok, true); // legitimate different id allowed
});

test('stale-data handling - age-based rejection', () => {
  const now = 1000;
  const last = 900;
  const maxAge = 50; // ms
  const isStale = (now - last) > maxAge;
  assert.equal(isStale, true);
});
