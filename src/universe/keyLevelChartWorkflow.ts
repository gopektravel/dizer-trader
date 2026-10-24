import type { KeyLevelId, KeyLevelStore } from './keyLevels';

/** Creates exactly one chart level, clears implicit setup defaults, and returns its identity. */
export function createUnconfiguredChartLevel(
  store: KeyLevelStore,
  symbol: string,
  price: number
): KeyLevelId | null {
  const existingIds = new Set(store.getKeyLevels(symbol).map((level) => level.id));
  const result = store.addKeyLevel(symbol, price);
  if (!result.ok) return null;
  const createdId = store.getKeyLevels(symbol).find((level) => !existingIds.has(level.id))?.id ?? null;
  if (!createdId) return null;
  const configured = store.setKeyLevelUiSetupPermission(symbol, createdId, []);
  return configured.ok ? createdId : null;
}

/** Completes H-LINE only after creation returned a real level identity. */
export function completeHlineCreation(
  createdId: KeyLevelId | null | void,
  select: (levelId: KeyLevelId) => void,
  deactivate: () => void
): boolean {
  if (typeof createdId !== 'string' || createdId === '') return false;
  select(createdId);
  deactivate();
  return true;
}
