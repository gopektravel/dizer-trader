import { describe, it, expect } from 'vitest';
import { deriveDirectionFromSetupPermissions } from '../keyLevelSetupPermission';
import { KeyLevelStore } from '../keyLevels';
import { completeHlineCreation, createUnconfiguredChartLevel } from '../keyLevelChartWorkflow';

function createMockPersist() {
  return { load: () => null, save: () => {} };
}

describe('key level UX - derived direction from setup permissions', () => {
  it('VOLCANO derives LONG', () => {
    expect(deriveDirectionFromSetupPermissions(['VOLCANO'])).toBe('LONG');
  });

  it('HAMMER derives SHORT', () => {
    expect(deriveDirectionFromSetupPermissions(['HAMMER'])).toBe('SHORT');
  });

  it('FLOOR BREAK derives SHORT', () => {
    expect(deriveDirectionFromSetupPermissions(['FLOOR_BREAK'])).toBe('SHORT');
  });

  it('HAMMER + FLOOR BREAK derives SHORT', () => {
    expect(deriveDirectionFromSetupPermissions(['HAMMER', 'FLOOR_BREAK'])).toBe('SHORT');
  });

  it('VOLCANO + HAMMER derives BOTH', () => {
    expect(deriveDirectionFromSetupPermissions(['VOLCANO', 'HAMMER'])).toBe('BOTH');
  });

  it('VOLCANO + FLOOR BREAK derives BOTH', () => {
    expect(deriveDirectionFromSetupPermissions(['VOLCANO', 'FLOOR_BREAK'])).toBe('BOTH');
  });

  it('all three derives BOTH', () => {
    expect(deriveDirectionFromSetupPermissions(['VOLCANO', 'HAMMER', 'FLOOR_BREAK'])).toBe('BOTH');
  });

  it('zero selected setups cannot be armed through UI flow', () => {
    expect(deriveDirectionFromSetupPermissions([])).toBeUndefined();
  });

  it('changing strategy selection updates underlying direction permission', () => {
    const store = new KeyLevelStore(createMockPersist());
    const sym = 'SPY';
    store.addKeyLevel(sym, 100);
    const levels = store.getKeyLevels(sym);
    const id = levels[0].id;
    
    // Start with VOLCANO only
    store.setKeyLevelUiSetupPermission(sym, id, ['VOLCANO']);
    expect(store.getKeyLevel(sym, id)?.direction).toBe('LONG');
    
    // Change to HAMMER
    store.setKeyLevelUiSetupPermission(sym, id, ['HAMMER']);
    expect(store.getKeyLevel(sym, id)?.direction).toBe('SHORT');
    
    // Change to both
    store.setKeyLevelUiSetupPermission(sym, id, ['VOLCANO', 'HAMMER']);
    expect(store.getKeyLevel(sym, id)?.direction).toBe('BOTH');
  });

  it('one level\'s strategy selection does not affect another level', () => {
    const store = new KeyLevelStore(createMockPersist());
    const sym = 'SPY';
    store.addKeyLevel(sym, 100);
    store.addKeyLevel(sym, 101);
    const levels = store.getKeyLevels(sym);
    const id1 = levels[0].id;
    const id2 = levels[1].id;
    
    store.setKeyLevelUiSetupPermission(sym, id1, ['VOLCANO']);
    store.setKeyLevelUiSetupPermission(sym, id2, ['HAMMER']);
    
    expect(store.getKeyLevel(sym, id1)?.direction).toBe('LONG');
    expect(store.getKeyLevel(sym, id2)?.direction).toBe('SHORT');
    expect(store.getKeyLevel(sym, id1)?.setupPermission).toEqual(['VOLCANO']);
    expect(store.getKeyLevel(sym, id2)?.setupPermission).toEqual(['HAMMER']);
  });

  it('newly drawn level remains DISARMED', () => {
    const store = new KeyLevelStore(createMockPersist());
    const sym = 'SPY';
    store.addKeyLevel(sym, 100);
    const levels = store.getKeyLevels(sym);
    expect(levels[0].armed).toBe(false);
  });

  it('cannot arm level with zero selected setups', () => {
    const store = new KeyLevelStore(createMockPersist());
    const sym = 'SPY';
    store.addKeyLevel(sym, 100);
    const levels = store.getKeyLevels(sym);
    const id = levels[0].id;
    store.setKeyLevelUiSetupPermission(sym, id, []);
    const result = store.setKeyLevelArmed(sym, id, true);
    expect(result.ok).toBe(false);
  });

  it('DISARM preserves the selected setup configuration', () => {
    const store = new KeyLevelStore(createMockPersist());
    store.addKeyLevel('SPY', 100);
    const id = store.getKeyLevels('SPY')[0].id;
    store.setKeyLevelUiSetupPermission('SPY', id, ['HAMMER', 'FLOOR_BREAK']);
    expect(store.setKeyLevelArmed('SPY', id, true).ok).toBe(true);
    expect(store.setKeyLevelArmed('SPY', id, false).ok).toBe(true);
    expect(store.getKeyLevel('SPY', id)).toMatchObject({
      armed: false,
      monitoring: false,
      direction: 'SHORT',
      setupPermission: ['HAMMER', 'FLOOR_BREAK'],
    });
  });

  it('removing the final setup from an armed level disarms it', () => {
    const store = new KeyLevelStore(createMockPersist());
    store.addKeyLevel('SPY', 100);
    const id = store.getKeyLevels('SPY')[0].id;
    store.setKeyLevelUiSetupPermission('SPY', id, ['VOLCANO']);
    store.setKeyLevelArmed('SPY', id, true);
    store.setKeyLevelUiSetupPermission('SPY', id, []);
    expect(store.getKeyLevel('SPY', id)).toMatchObject({
      armed: false,
      monitoring: false,
      setupPermission: [],
    });
  });

  it('H-LINE creates exactly one unconfigured, DISARMED level and returns its ID', () => {
    const store = new KeyLevelStore(createMockPersist());
    const id = createUnconfiguredChartLevel(store, 'SPY', 799.7);
    expect(id).toBeTruthy();
    expect(store.getKeyLevels('SPY')).toHaveLength(1);
    expect(store.getKeyLevel('SPY', id!)).toMatchObject({
      price: 799.7,
      armed: false,
      monitoring: false,
      setupPermission: [],
    });
  });

  it('successful H-LINE completion selects the new ID and exits; failure does neither', () => {
    const selected: string[] = [];
    let active = true;
    expect(completeHlineCreation('level-1', (id) => selected.push(id), () => { active = false; })).toBe(true);
    expect(selected).toEqual(['level-1']);
    expect(active).toBe(false);

    active = true;
    expect(completeHlineCreation(null, (id) => selected.push(id), () => { active = false; })).toBe(false);
    expect(selected).toEqual(['level-1']);
    expect(active).toBe(true);
  });
});
