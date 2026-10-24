const fs = require('fs');
const p = 'src/paper/engine.ts';
const lines = fs.readFileSync(p, 'utf8').split('\n');

// ── PHASE 1: remove EVERY 4R-based risk rejection gate. ───────────────────────────────
//
// 4R IS A PROFIT-TAKING TARGET, NOT A RISK LIMIT. There must be NO 4R-based risk
// rejection gate anywhere in the paper engine.
//
// Removed:
//   * ADD_MODELED_4R_EXCEEDED  (executeSignal + doublePosition)
//   * ADD_ACTUAL_4R_EXCEEDED   (already removed in the previous phase)
//
// PRESERVED (independently approved safeguards):
//   * the ADD LIMIT  (max two position-increasing actions per sequence)
//   * the INCREMENTAL 1R GATE on DOUBLE (openQtyBefore × ATR ≤ 1R)
//   * the per-entry 1R SIZING rule ($0.50 sizing-ATR cap, floor(1R / sizingATR))
//   * the NO-VALID-OLD-STOP refusal (a position must be protectable)
//   * the +4R / +10R PROFIT-TAKING TARGETS (unchanged)

const out = [];
let removedBlocks = 0;
for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];

  // ── executeSignal: the MODELED 4R CAP block ──
  if (line.includes('THE MODELED 4R CAP.') && (lines[i + 1] || '').includes('const modeled4R = 4 * rNow;')) {
    // Skip to the closing brace of the `if` that performs the rejection.
    let depth = 0;
    let started = false;
    while (i < lines.length) {
      for (const ch of lines[i]) {
        if (ch === '{') {
          depth += 1;
          started = true;
        } else if (ch === '}') {
          depth -= 1;
        }
      }
      i += 1;
      if (started && depth === 0) break;
    }
    i -= 1;
    removedBlocks += 1;
    // Drop a trailing blank line if the next line is blank.
    if (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
    continue;
  }

  // ── doublePosition: the MODELED 4R CAP block (no header comment) ──
  if (line.trim() === '// ─── THE MODELED 4R CAP. ───') {
    let depth = 0;
    let started = false;
    while (i < lines.length) {
      for (const ch of lines[i]) {
        if (ch === '{') {
          depth += 1;
          started = true;
        } else if (ch === '}') {
          depth -= 1;
        }
      }
      i += 1;
      if (started && depth === 0) break;
    }
    i -= 1;
    removedBlocks += 1;
    if (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
    continue;
  }

  out.push(line);
}

if (removedBlocks !== 2) {
  console.error('expected to remove 2 modeled-4R blocks, removed ' + removedBlocks);
  process.exit(1);
}

let text = out.join('\n');

// ── The now-unused locals in doublePosition. ──
text = text.replace(
  `    const rNow = this.currentRUSD();
    const modeledBefore = this.modeledRiskUSD(state);
    const openQtyBefore = this.openQuantity(state);
    const projectedModeled = modeledBefore + sizing.shares * sizing.atr;
    const modeled4R = 4 * rNow;
`,
  `    const rNow = this.currentRUSD();
    const openQtyBefore = this.openQuantity(state);
`
);

fs.writeFileSync(p, text, 'utf8');
console.log('Removed ' + removedBlocks + ' modeled-4R risk rejection blocks');
