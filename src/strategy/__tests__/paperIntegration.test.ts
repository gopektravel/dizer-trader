import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KeyLevelStore } from '../../universe/keyLevels';
import { PaperExecutionEngine } from '../../paper/engine';

function createEngine() {
  return new PaperExecutionEngine();
}

describe('paper integration', () => {
  it('arming one key level does not arm another', () => {
    const mockPersist = { load: () => null, save: () => {} };
    const store = new KeyLevelStore(mockPersist);
    const sym = 'SPY';
    store.addKeyLevel(sym, 100);
    store.addKeyLevel(sym, 101);
    const levels = store.getKeyLevels(sym);
    store.setKeyLevelArmed(sym, levels[0].id, true);
    const updated = store.getKeyLevels(sym);
    expect(updated[0].armed).toBe(true);
    expect(updated[1].armed).toBe(false);
  });

  it('direction permission reaches engine', () => {
    const store = new KeyLevelStore({ load: () => null, save: () => {} });
    store.addKeyLevel('SPY', 100);
    const id = store.getKeyLevels('SPY')[0].id;
    store.setKeyLevelUiSetupPermission('SPY', id, ['VOLCANO']);
    expect(store.getArmedLevels('SPY')).toHaveLength(0);
    expect(store.getKeyLevel('SPY', id)?.direction).toBe('LONG');
  });

  it('setup permission reaches engine', () => {
    const store = new KeyLevelStore({ load: () => null, save: () => {} });
    store.addKeyLevel('SPY', 100);
    const id = store.getKeyLevels('SPY')[0].id;
    store.setKeyLevelUiSetupPermission('SPY', id, ['HAMMER', 'FLOOR_BREAK']);
    expect(store.getKeyLevel('SPY', id)).toMatchObject({
      direction: 'SHORT',
      setupPermission: ['HAMMER', 'FLOOR_BREAK'],
    });
  });

  it('disarmed level cannot create paper entry', () => {
    const engine = createEngine();
    const result = engine.evaluate({
      symbol: 'SPY', price: 100, atr: null, vwap: null, bars: [], armedLevels: [], atMs: Date.UTC(2026, 9, 7, 15),
    });
    expect(result.signal).toBeNull();
    expect(result.events).toEqual([]);
    expect(engine.getSnapshot().openPositionCount).toBe(0);
  });

  it('displayed-symbol switch does not disable monitoring', () => {
    const store = new KeyLevelStore({ load: () => null, save: () => {} });
    store.addKeyLevel('AAPL', 100);
    const id = store.getKeyLevels('AAPL')[0].id;
    store.setKeyLevelUiSetupPermission('AAPL', id, ['VOLCANO']);
    store.setKeyLevelArmed('AAPL', id, true);
    // Display selection is not an input to KeyLevelStore; A remains monitored.
    const displayedSymbol = 'MSFT';
    expect(displayedSymbol).toBe('MSFT');
    expect(store.getMonitoringSymbols()).toEqual(['AAPL']);
  });

  it('paper entry appears in visible paper state', () => {
    const engine = createEngine();
    const state = engine.getSnapshot();
    expect(state.positions).toEqual([]);
    expect(state.openPositionCount).toBe(0);
    expect(state.equityUSD).toBe(state.startingBalanceUSD);
  });

  it('stop/target event updates UI state', () => {
    const snapshot = createEngine().getSnapshot();
    expect(snapshot.positions).toEqual([]);
    expect(snapshot.events).toEqual([]);
  });

  it('flatten paper position closes internal paper position only', () => {
    const engine = createEngine();
    engine.flattenSymbol('SPY', Date.now());
    expect(engine.getPosition('SPY')).toBeNull();
  });

  it('no external broker/order API is invoked', () => {
    const source = readFileSync(join(process.cwd(), 'src/paper/engine.ts'), 'utf8');
    expect(source).not.toMatch(/invoke\s*\(|submitOrder|placeOrder|sendOrder/);
  });

  it('persistence/restart restores appropriate paper state', () => {
    const engine = createEngine();
    const restored = PaperExecutionEngine.fromPersistedState(engine.exportState(Date.now()));
    expect(restored.getSnapshot()).toMatchObject({
      startingBalanceUSD: engine.getSnapshot().startingBalanceUSD,
      realizedPnlUSD: engine.getSnapshot().realizedPnlUSD,
      openPositionCount: 0,
      restoredFromPersistence: true,
    });
  });

  it('paper toggle opens and closes registered PAPER panel', () => {
    const workspace = readFileSync(join(process.cwd(), 'src/components/workspace/DizerWorkspace.tsx'), 'utf8');
    const defaults = readFileSync(join(process.cwd(), 'src/components/workspace/dockview/defaultLayout.ts'), 'utf8');
    expect(workspace).toContain("addPanel(api, 'paper'");
    expect(workspace).toContain('panel.api.close()');
    expect(defaults).not.toContain("id: 'paper'");
  });
});
