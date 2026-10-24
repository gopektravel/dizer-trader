const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Fix 1: Fix computeStopExposure - remove direction parameter, add let total = 0
content = content.replace(
  `private computeStopExposure(legs: readonly StopLeg[], fillPrice: number, direction: Direction): number {
    for (const leg of legs) {
      if (!leg.active || leg.quantity <= 0) continue;
      // For the new leg, use the fillPrice passed in; for existing legs, use their source lot's fill price
      // We'll use the fillPrice for all legs as a conservative estimate (since we don't have per-lot fill prices here)
      // In practice, the new leg uses the new fill price, existing legs use their original fill prices
      // For simplicity and conservatism, we use the provided fillPrice for all legs
      total += leg.quantity * Math.abs(leg.stopPrice - fillPrice);
    }
    return total;
  }`,
  `private computeStopExposure(legs: readonly StopLeg[], fillPrice: number): number {
    let total = 0;
    for (const leg of legs) {
      if (!leg.active || leg.quantity <= 0) continue;
      // For the new leg, use the fillPrice passed in; for existing legs, use their source lot's fill price
      // We'll use the fillPrice for all legs as a conservative estimate (since we don't have per-lot fill prices here)
      // In practice, the new leg uses the new fill price, existing legs use their original fill prices
      // For simplicity and conservatism, we use the provided fillPrice for all legs
      total += leg.quantity * Math.abs(leg.stopPrice - fillPrice);
    }
    return total;
  }`
);

// Add missing methods after computeStopExposure
content = content.replace(
  `return total;
  }

  /**
   * Rebuilds an engine from persisted state (ǟ�?s�'��31/ǟ�?s�'��AG).
   *`,
  `return total;
  }

  /**
   * Deep-merges settings so a partial patch can never drop a nested time rule or threshold.
   */
  static mergeSettings(base: PaperSettings, patch?: PaperSettingsPatch): PaperSettings {
    if (!patch) return base;
    return {
      startingBalanceUSD: patch.startingBalanceUSD ?? base.startingBalanceUSD,
      riskUSD: patch.riskUSD ?? base.riskUSD,
      riskPercent: patch.riskPercent ?? base.riskPercent,
      timeRules: patch.timeRules
        ? { ...base.timeRules, ...patch.timeRules }
        : base.timeRules,
      confirmations: patch.confirmations
        ? { ...base.confirmations, ...patch.confirmations }
        : base.confirmations,
      logNoTradeRejections: patch.logNoTradeRejections ?? base.logNoTradeRejections,
    };
  }

  /**
   * Reconciles stops without emitting events (used during state restoration).
   */
  private reconcileStopsQuietly(state: SymbolState): void {
    const { stops, uncoveredShares } = reconcileStops(state.stops, this.openQuantity(state));
    state.stops = stops;
    if (uncoveredShares > 0) {
      // This should not happen with valid restored state, but log if it does
      console.warn(\`Restored state has \${uncoveredShares} uncovered shares for \${state.symbol}\`);
    }
  }

  /**
   * Returns the total open quantity for a symbol.
   */
  openQuantity(state: SymbolState): number {
    return state.lots
      .filter((l) => l.openQuantity > 0)
      .reduce((sum, l) => sum + l.openQuantity, 0);
  }

  /**
   * Returns all events for a given symbol.
   */
  getEvents(symbol: string): readonly ExecutionEvent[] {
    return this.events.filter((e) => e.symbol === symbol);
  }

  /**
   * Rebuilds an engine from persisted state (ǟ�?s�'��31/ǟ�?s�'��AG).`
);

fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
console.log('Fixed engine.ts');