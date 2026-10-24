/**
 * Paper Party — internal paper-execution module barrel.
 *
 * Everything here is pure TypeScript with no React, no Tauri and no provider access. The
 * React binding (`store.ts`) is the ONLY file in this module that knows about React, which
 * keeps the engine and its tests runnable in a plain Node environment.
 *
 * WHAT THIS MODULE IS NOT: a broker. There is no order API call anywhere below. The fills
 * are Dizer marking its own book, and the shapes are designed so that a future adapter can
 * CONSUME this event stream without the strategy layer changing.
 */

export * from './types';
export * from './sizing';
export * from './confirmations';
export * from './timeRules';
export * from './stops';
export * from './hammerWindow';
export * from './setups';
export * from './engine';
export * from './persistence';
export * from './store';