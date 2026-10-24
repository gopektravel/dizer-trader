const fs = require('fs');

// ── engine.ts: the add-limit refusal says how many adds are spent, out of the maximum. ──
{
  const p = 'src/paper/engine.ts';
  let c = fs.readFileSync(p, 'utf8');

  const oldLimit = "reason: `Add refused: the sequence already has ${state.addCount} adds (maximum 2 per sequence). A full exit starts a new sequence with a fresh count.`,";
  const newLimit = "reason: `Add refused: the sequence already has ${state.addCount}/${MAX_ADDS_PER_SEQUENCE} adds (maximum ${MAX_ADDS_PER_SEQUENCE} per sequence). A full exit starts a new sequence with a fresh count.`,";
  if (!c.includes(oldLimit)) {
    console.error('ADD LIMIT REASON NOT FOUND');
    process.exit(1);
  }
  c = c.replace(oldLimit, newLimit);

  const anchor = "export const MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL = 2;";
  const withConst =
    anchor +
    "\n\n/**\n * \u00a7add rule: the maximum number of position-increasing actions per trade sequence.\n *\n * The initial ENTRY does not count. A third add is refused with `ADD_LIMIT_EXCEEDED`, and a\n * full exit starts a genuinely new sequence with a fresh count.\n */\nexport const MAX_ADDS_PER_SEQUENCE = 2;";
  if (!c.includes(anchor)) {
    console.error('CONST ANCHOR NOT FOUND');
    process.exit(1);
  }
  c = c.replace(anchor, withConst);

  fs.writeFileSync(p, c, 'utf8');
  console.log('engine.ts: add-limit reason updated');
}

// ── visualAddLimit.test.ts: the VWAP add now obeys the approved 75/25 rule. ──────────────
{
  const p = 'src/scenario/__tests__/visualAddLimit.test.ts';
  let c = fs.readFileSync(p, 'utf8');

  const oldBlock = `    // §17: 75% of the position is re-protected on the VWAP legs, 25% keeps its original stop.
    const stops = vwapView!.position!.stops;
    expect(stops.some((s) => s.kind === 'VWAP_1ATR' && s.active)).toBe(true);
    expect(stops.some((s) => s.kind === 'VWAP_2ATR' && s.active)).toBe(true);
  });`;

  const newBlock = `    // §75/25: the WHOLE position is re-protected into exactly TWO groups after the
    // add — 75% NEW at the actual add fill ± 1 observed ATR, and 25% OLD at the most
    // protective valid pre-add stop. The old §17 VWAP±1ATR/±2ATR structure is GONE: a VWAP
    // add uses the SAME fill ± 1 ATR rule as every other add.
    const stops = vwapView!.position!.stops;
    const active = stops.filter((s) => s.active);
    expect(active).toHaveLength(2);
    expect(active.some((s) => s.kind === 'ADD_SHORT_ATR')).toBe(true);
    expect(active.some((s) => s.kind.startsWith('OLD_'))).toBe(true);
    expect(active.some((s) => s.kind === 'VWAP_1ATR')).toBe(false);
    expect(active.some((s) => s.kind === 'VWAP_2ATR')).toBe(false);
    const totalQty = active.reduce((a, s) => a + s.quantity, 0);
    const newLeg = active.find((s) => s.kind === 'ADD_SHORT_ATR')!;
    expect(newLeg.quantity).toBe(Math.floor(totalQty * 0.75));
  });`;

  if (!c.includes(oldBlock)) {
    console.error('VISUAL VWAP BLOCK NOT FOUND');
    process.exit(1);
  }
  c = c.replace(oldBlock, newBlock);

  fs.writeFileSync(p, c, 'utf8');
  console.log('visualAddLimit.test.ts: VWAP expectations updated to the 75/25 rule');
}
