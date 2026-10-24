/**
 * Paper Party — the React binding for the paper-execution engine.
 *
 * THE ONLY FILE IN `src/paper/` THAT KNOWS ABOUT REACT.
 *
 * That is a deliberate boundary, not an accident: the engine, sizing, stops and setup
 * detection all run in plain Node, so the whole trading machine is testable without a DOM
 * and without React's render cycle. Only this file binds it to the view layer.
 *
 * THREE RESPONSIBILITIES, KEPT SEPARATE
 *
 *  1. OWNING the engine instance, so exactly one exists for the app's lifetime and the UI
 *     cannot accidentally construct a second, divergent book.
 *  2. BINDING it to React with `useSyncExternalStore`, using a cheap monotonic `revision`
 *     as the snapshot identity. The revision changes on every mutation, so a re-render is
 *     triggered exactly when something actually happened — not on every market tick.
 *  3. PERSISTING, DEBOUNCED. Saving on every event would write to localStorage per bar,
 *     which on a busy tape is hundreds of writes a minute.
 */

import { useSyncExternalStore } from 'react';
import {
  PaperExecutionEngine,
  DEFAULT_PAPER_SETTINGS,
  type PaperExecutionEngineOptions,
  type PaperSettings,
  type PaperSettingsPatch,
  type PaperSnapshot,
} from './engine';
import {
  clearPaperState,
  loadPaperState,
  savePaperState,
  storedPaperStateIsUnreadable,
} from './persistence';

/**
 * How long after the last mutation before the paper state is written.
 *
 * Long enough to coalesce a burst of fills on one bar into a single write, short enough
 * that a crash loses at most one bar's worth of state.
 */
export const PERSIST_DEBOUNCE_MS = 400;

export class PaperTradingStore {
  readonly engine: PaperExecutionEngine;

  /**
   * True when a payload was present but rejected. The UI shows this rather than silently
   * starting from defaults, because "your paper history was unreadable" and "you have no
   * history yet" are very different facts to a trader.
   */
  readonly hadUnreadableStoredState: boolean;

  /** True when the engine was rebuilt from a persisted payload (§31/§AG). */
  readonly restored: boolean;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private cachedSnapshot: PaperSnapshot;

  constructor(options: PaperExecutionEngineOptions = {}) {
    this.hadUnreadableStoredState = storedPaperStateIsUnreadable();
    const stored = loadPaperState();
    if (stored) {
      this.engine = PaperExecutionEngine.fromPersistedState(stored, options);
      this.restored = true;
    } else {
      this.engine = new PaperExecutionEngine({
        // Explicit defaults, so a missing payload cannot leave risk or balance undefined.
        settings: { ...DEFAULT_PAPER_SETTINGS, ...(options.settings ?? {}) },
        ...(options.now ? { now: options.now } : {}),
      });
      this.restored = false;
    }
    this.cachedSnapshot = this.engine.getSnapshot();
    this.engine.subscribe(this.handleChange);
  }

  /**
   * Subscribers get a snapshot whose identity changes ONLY when the engine mutated.
   *
   * Returning a fresh object every call would make `useSyncExternalStore` loop forever,
   * because React re-reads the snapshot after every render to check for tearing.
   */
  getSnapshot = (): PaperSnapshot => this.cachedSnapshot;

  subscribe = (listener: () => void): (() => void) => {
    return this.engine.subscribe(listener);
  };

  private handleChange = (): void => {
    this.cachedSnapshot = this.engine.getSnapshot();
    this.schedulePersist();
  };

  private schedulePersist(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      savePaperState(this.engine);
    }, PERSIST_DEBOUNCE_MS);
  }

  /** Forces an immediate write. Used on window unload and by the tests. */
  flush(): ReturnType<typeof savePaperState> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return savePaperState(this.engine);
  }

  /** Cancels a pending write. Called when the store is torn down. */
  dispose(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.engine.subscribe(() => {
      /* no-op subscription released below */
    })();
  }

  updateSettings(patch: PaperSettingsPatch): PaperSettings {
    return this.engine.updateSettings(patch);
  }

  updatePaperStop(
    symbol: string,
    updates: ReadonlyArray<{ legId: string; stopPrice: number }>
  ): { ok: boolean; error?: string; previousStops?: ReadonlyArray<{ legId: string; stopPrice: number }> } {
    return this.engine.updatePaperStop(symbol, updates);
  }

  /** Flattens everything and clears the persisted payload (§28). */
  resetAccount(): void {
    this.engine.resetAll();
    clearPaperState();
    this.flush();
  }

  /** One store per app lifetime. Module-level so two components cannot each make one. */
  private static instance: PaperTradingStore | null = null;

  /** The app-wide store. Pass `createNew` in tests that need isolation. */
  static get(): PaperTradingStore {
    if (!PaperTradingStore.instance) {
      PaperTradingStore.instance = new PaperTradingStore();
    }
    return PaperTradingStore.instance;
  }

  /** Drops the singleton. Tests only. */
  static resetInstance(): void {
    PaperTradingStore.instance?.dispose();
    PaperTradingStore.instance = null;
  }
}

/** The app-wide store, as a hook. */
export function usePaperTradingStore(): PaperTradingStore {
  return PaperTradingStore.get();
}

/**
 * Subscribes to the paper snapshot.
 *
 * `useSyncExternalStore` is used rather than `useState` + `useEffect` because it
 * guarantees React cannot render a torn mix of two revisions, which matters here: a
 * position quantity and its stop legs are shown together and must agree.
 */
export function usePaperSnapshot(): PaperSnapshot {
  const store = usePaperTradingStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}