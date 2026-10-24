const fs = require('fs');

// ── types.ts: add the STOP_TRAILED event kind. ───────────────────────────────────────
{
  const p = 'src/paper/types.ts';
  let c = fs.readFileSync(p, 'utf8');
  const old = `    | 'QUOTE_STALE'
    | 'STOP_CANCELLED';`;
  const neu = `    | 'QUOTE_STALE'
    | 'STOP_CANCELLED'
    /**
     * A VWAP TRAIL moved one or more protective stops. Not a fill: no shares changed hands.
     * Journalled so a reader can see WHEN a stop moved and WHY, which is the whole point of
     * a trailing rule being visible rather than silent.
     */
    | 'STOP_TRAILED';`;
  if (!c.includes(old)) {
    console.error('types.ts: STOP_CANCELLED anchor not found');
    process.exit(1);
  }
  c = c.replace(old, neu);
  fs.writeFileSync(p, c, 'utf8');
  console.log('types.ts: added STOP_TRAILED');
}

// ── engine.ts: the VWAP trailing implementation. ───────────────────────────────────────
{
  const p = 'src/paper/engine.ts';
  let c = fs.readFileSync(p, 'utf8');

  // (1) The onPrice input gains an optional VWAP and an optional observed ATR.
  const oldInput = `  onPrice(input: {
    symbol: string;
    price: number;
    atMs?: number;
    receivedAtMs?: number;
  }): readonly ExecutionEvent[] {`;
  const newInput = `  onPrice(input: {
    symbol: string;
    price: number;
    atMs?: number;
    receivedAtMs?: number;
    /**
     * The session VWAP at this print, used by the VWAP TRAILING rule.
     *
     * Omitted means "no VWAP observed", and the trailing rule does nothing. It is never
     * guessed: a trailing stop anchored to a VWAP nobody supplied would be a fabricated
     * risk level.
     */
    vwap?: number;
    /**
     * The OBSERVED ATR (uncapped) at this print, used as the trailing offset.
     *
     * Omitted means the engine uses the average OBSERVED ATR of the open lots \u2014 never the
     * $0.50 sizing-capped ATR. The trailing offset is a risk distance, not a sizing
     * distance, so it must use the real one.
     */
    atr?: number;
  }): readonly ExecutionEvent[] {`;
  if (!c.includes(oldInput)) {
    console.error('engine.ts: onPrice signature not found');
    process.exit(1);
  }
  c = c.replace(oldInput, newInput);

  // (2) The trailing rule, applied between the stops and the profit targets.
  const oldRun = `    produced.push(...this.processStops(state, input.price, atMs));
    produced.push(...this.processProfitTargets(state, input.price, atMs));

    if (produced.length > 0) this.bump();
    return produced;
  }`;
  const newRun = `    produced.push(...this.processStops(state, input.price, atMs));

    // \u2500\u2500\u2500 VWAP TRAILING \u2500\u2500\u2500
    //
    // The stops are evaluated BEFORE the trail, on purpose: a print that breaks the existing
    // stop fills at that stop's own price. Trailing first would move the stop toward the
    // print and fill a bit better than the market gave, which is the optimistic assumption
    // the engine refuses to make anywhere else.
    //
    // The trail then tightens the stop for the ticks that follow, and the profit targets
    // run after it so the runner's legs are the ones that get trailed.
    produced.push(...this.applyVwapTrailing(state, input.vwap, input.atr, atMs));

    produced.push(...this.processProfitTargets(state, input.price, atMs));

    if (produced.length > 0) this.bump();
    return produced;
  }`;
  if (!c.includes(oldRun)) {
    console.error('engine.ts: onPrice run block not found');
    process.exit(1);
  }
  c = c.replace(oldRun, newRun);

  // (3) The trailing method itself.
  const anchor = `  /**
   * \u00a78: the stop execution loop.`;
  const trailing = `  /**
   * \u00a7VWAP TRAILING \u2014 a MONOTONIC, DIRECTIONAL stop-tightening rule.
   *
   * THE FORMULA (one OBSERVED ATR, uncapped \u2014 never the $0.50 sizing ATR):
   *
   *   LONG:   candidateStop = VWAP \u2212 observedATR   \u2192   newStop = max(existingStop, candidateStop)
   *   SHORT:  candidateStop = VWAP + observedATR   \u2192   newStop = min(existingStop, candidateStop)
   *
   * The `max`/`min` is what makes it MONOTONIC: a stop can only ever move TOWARD the
   * price, never away from it. A VWAP that moves the wrong way therefore leaves every
   * stop exactly where it was \u2014 the rule cannot loosen protection, and it cannot be
   * talked into a worse fill.
   *
   * WHICH STOP GROUPS ARE ELIGIBLE \u2014 the AMBIGUITY, AND THE POLICY CHOSEN.
   *
   * The recovered engine does not establish an eligibility rule: the pre-75/25 code had
   * separate VWAP legs (VWAP_1ATR / VWAP_2ATR) that trailed by construction, and the 75/25
   * reallocation replaced them with a single NEW leg at fill \u00b1 1 ATR plus an OLD group at
   * the most protective pre-add stop. Nothing in the recovered source says which of those
   * groups may trail.
   *
   * THE POLICY IMPLEMENTED HERE: EVERY ACTIVE STOP LEG OF THE POSITION IS ELIGIBLE.
   *
   * The reasons, so the choice is auditable rather than invisible:
   *
   *  1. The rule is strictly monotonic in the protective direction, so including a leg can
   *     only ever tighten it. A narrower rule could not make the book SAFER; it could only
   *     make it less protected.
   *  2. The 75/25 OLD group is 25% of the position and sits at the most protective
   *     pre-add stop. Excluding it would leave a quarter of the position without a
   *     VWAP-anchored stop, which is the opposite of what the rule is for.
   *  3. The owner\'s requirement names "eligible active stop groups, INCLUDING THE RUNNER".
   *     The runner is whatever shares remain after a profit target, and they sit on
   *     whichever legs are still active. If the eligibility rule excluded some legs, the
   *     runner would sometimes have no trailing stop at all.
   *
   * Trailing changes PRICES ONLY. The 75/25 share allocation is untouched: the NEW and OLD
   * groups keep their quantities, and the retired (inactive) legs are never resurrected.
   */
  private applyVwapTrailing(
    state: SymbolState,
    vwap: number | undefined,
    observedAtr: number | undefined,
    atMs: number
  ): ExecutionEvent[] {
    const produced: ExecutionEvent[] = [];
    if (!Number.isFinite(vwap) || (vwap as number) <= 0) return produced;
    if (state.direction === null) return produced;

    const atr = this.trailingAtr(state, observedAtr);
    if (atr === null || !(atr > 0)) return produced;

    const openQty = this.openQuantity(state);
    if (openQty <= 0) return produced;

    const vwapPrice = vwap as number;
    const direction = state.direction;
    const candidateRaw =
      direction === 'LONG' ? vwapPrice - atr : vwapPrice + atr;
    if (!Number.isFinite(candidateRaw)) return produced;
    const candidate = roundStopToTick(candidateRaw, direction);

    const before = this.stopViews(state);
    const changed: { legId: string; kind: StopKind; from: number; to: number; quantity: number }[] = [];

    // Only ACTIVE legs with shares are eligible. A retired leg is never resurrected.
    state.stops = state.stops.map((leg) => {
      if (!leg.active || leg.quantity <= 0) return leg;
      const tightened =
        direction === 'LONG'
          ? candidate > leg.stopPrice
            ? candidate
            : leg.stopPrice
          : candidate < leg.stopPrice
            ? candidate
            : leg.stopPrice;
      if (tightened === leg.stopPrice) return leg;
      changed.push({
        legId: leg.id,
        kind: leg.kind,
        from: leg.stopPrice,
        to: tightened,
        quantity: leg.quantity,
      });
      return { ...leg, stopPrice: tightened };
    });

    if (changed.length === 0) return produced;

    // The quantities are untouched by a trail, but the \u00a727 invariant is re-asserted so a
    // trail can never leave a leg protecting more shares than are open.
    this.reconcileStopsQuietly(state);
    if (!stopsAreConsistent(state.stops, this.openQuantity(state))) {
      throw new Error(
        \`Stop invariant violated for \${state.symbol} after a VWAP trail: active=\${activeStopQuantity(state.stops)} open=\${this.openQuantity(state)}\`
      );
    }

    const after = this.stopViews(state);
    produced.push(
      this.record('STOP_TRAILED', state.symbol, atMs, {
        setup: this.latestSetup(state),
        direction,
        quantity: changed.reduce((sum, c) => sum + c.quantity, 0),
        triggerPrice: vwapPrice,
        fillPrice: vwapPrice,
        atr,
        atrSource: 'INPUT_OVERRIDE',
        stopStructureBefore: before,
        stopStructureAfter: after,
        positionBefore: this.positionView(state) ?? undefined,
        positionAfter: this.positionView(state) ?? undefined,
        reason: \`VWAP trail: \${changed.length} stop group(s) tightened toward VWAP \${vwapPrice.toFixed(2)} \u00b1 \${atr.toFixed(4)} observed ATR (\${direction}). \${changed
          .map((c) => \`\${c.kind} \${c.quantity} sh \${c.from.toFixed(2)} \u2192 \${c.to.toFixed(2)}\`)
          .join('; ')}. A stop never loosens.\`,
        reasonCode: 'STOP_TRAILED',
      })
    );
    return produced;
  }

  /**
   * The OBSERVED ATR used as the trailing offset.
   *
   * The caller\'s live ATR wins when supplied. Otherwise the engine falls back to the
   * average OBSERVED ATR of the open lots \u2014 the ATR captured at each lot\'s own entry \u2014
   * which is never the $0.50 sizing-capped ATR.
   */
  private trailingAtr(state: SymbolState, observedAtr: number | undefined): number | null {
    if (observedAtr !== undefined && Number.isFinite(observedAtr) && observedAtr > 0) {
      return observedAtr;
    }
    const open = state.lots.filter((l) => l.openQuantity > 0 && Number.isFinite(l.atr) && l.atr > 0);
    if (open.length === 0) return null;
    let total = 0;
    for (const lot of open) total += lot.atr;
    return total / open.length;
  }

  /**
   * \u00a78: the stop execution loop.`;
  if (!c.includes(anchor)) {
    console.error('engine.ts: processStops anchor not found');
    process.exit(1);
  }
  c = c.replace(anchor, trailing);

  // (4) The `roundStopToTick` import.
  const oldImp = `import {
  averageEntry,
  currentRUsd,
  openPnL as computeOpenPnL,
  rMultiple,
  roundToTick,
  sizeEntry,
  tickSizeFor,
  type SizingResult,
} from './sizing';`;
  const newImp = `import {
  averageEntry,
  currentRUsd,
  openPnL as computeOpenPnL,
  rMultiple,
  roundStopToTick,
  roundToTick,
  sizeEntry,
  tickSizeFor,
  type SizingResult,
} from './sizing';`;
  if (!c.includes(oldImp)) {
    console.error('engine.ts: sizing import not found');
    process.exit(1);
  }
  c = c.replace(oldImp, newImp);

  // (5) The `StopKind` type is now used by the trailing method.
  const oldTypes = `  SetupId,
  StopLeg,
  StopLegView,`;
  const newTypes = `  SetupId,
  StopKind,
  StopLeg,
  StopLegView,`;
  if (!c.includes(oldTypes)) {
    console.error('engine.ts: types import not found');
    process.exit(1);
  }
  c = c.replace(oldTypes, newTypes);

  fs.writeFileSync(p, c, 'utf8');
  console.log('engine.ts: VWAP trailing implemented');
}
