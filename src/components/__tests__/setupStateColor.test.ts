/// <reference types="node" />
/**
 * Beta 0.1.25 — SETUP-STATE COLOUR mapping.
 *
 * ONE key level maps to exactly ONE of five setup-state colours. This suite pins the mapping
 * and, just as importantly, pins that an UNSUPPORTED combination is never given an invented
 * colour: it falls back to the neutral no-setup yellow.
 *
 * The colour is a PURE function of the setup set and takes NO armed flag: a disarmed level
 * keeps the colour its setups assign. Armed/disarmed is carried by separate line styling.
 */
import { describe, expect, it } from 'vitest';
import {
  SETUP_STATE_BLUE,
  SETUP_STATE_GREEN,
  SETUP_STATE_PURPLE,
  SETUP_STATE_RED,
  SETUP_STATE_YELLOW,
  setupStateColor,
  setupStateLabel,
} from '../setupStateColor';

describe('setupStateColor — the five supported states', () => {
  it('pins the five exact hex values', () => {
    expect(SETUP_STATE_YELLOW).toBe('#FFD51F');
    expect(SETUP_STATE_GREEN).toBe('#22C55E');
    expect(SETUP_STATE_PURPLE).toBe('#A855F7');
    expect(SETUP_STATE_RED).toBe('#EF4444');
    expect(SETUP_STATE_BLUE).toBe('#3B82F6');
  });

  it('no setup -> YELLOW', () => {
    expect(setupStateColor([])).toBe(SETUP_STATE_YELLOW);
  });

  it('Volcano only -> GREEN', () => {
    expect(setupStateColor(['VOLCANO'])).toBe(SETUP_STATE_GREEN);
  });

  it('Hammer only -> PURPLE', () => {
    expect(setupStateColor(['HAMMER'])).toBe(SETUP_STATE_PURPLE);
  });

  it('Floor Break only -> RED', () => {
    expect(setupStateColor(['FLOOR_BREAK'])).toBe(SETUP_STATE_RED);
  });

  it('Volcano + Hammer -> BLUE (one state, order-independent)', () => {
    expect(setupStateColor(['VOLCANO', 'HAMMER'])).toBe(SETUP_STATE_BLUE);
    expect(setupStateColor(['HAMMER', 'VOLCANO'])).toBe(SETUP_STATE_BLUE);
  });
});

describe('setupStateColor — unsupported combinations are neutral, never invented', () => {
  it('Volcano + Floor Break -> YELLOW', () => {
    expect(setupStateColor(['VOLCANO', 'FLOOR_BREAK'])).toBe(SETUP_STATE_YELLOW);
  });

  it('Hammer + Floor Break -> YELLOW', () => {
    expect(setupStateColor(['HAMMER', 'FLOOR_BREAK'])).toBe(SETUP_STATE_YELLOW);
  });

  it('Volcano + Hammer + Floor Break -> YELLOW', () => {
    expect(setupStateColor(['VOLCANO', 'HAMMER', 'FLOOR_BREAK'])).toBe(SETUP_STATE_YELLOW);
  });

  it('an unknown setup id does not change the recognised state', () => {
    expect(setupStateColor(['VOLCANO', 'SOMETHING'])).toBe(SETUP_STATE_GREEN);
  });
});

describe('setupStateColor — independent of armed/disarmed', () => {
  it('takes no armed flag, so the setup colour cannot change (or be lost) on disarm', () => {
    // Arity is 1: armed/disarmed is NOT an input to the colour. A disarmed level therefore
    // keeps its setup colour; the armed state is communicated by separate line styling.
    expect(setupStateColor.length).toBe(1);
  });
});

/**
 * The compact chart label must mirror the SAME five-state system as the colour, so the
 * label and the colour can never contradict each other on screen.
 */
describe('setupStateLabel — compact labels mirror the five-state colour system', () => {
  it('single setups use their short names', () => {
    expect(setupStateLabel(['VOLCANO'])).toBe('VOLCANO');
    expect(setupStateLabel(['HAMMER'])).toBe('HAMMER');
    // Floor Break is shown as FLOOR on the chart.
    expect(setupStateLabel(['FLOOR_BREAK'])).toBe('FLOOR');
  });

  it('Volcano + Hammer is V+H — never HAMMER alone (which would hide the Volcano leg)', () => {
    expect(setupStateLabel(['VOLCANO', 'HAMMER'])).toBe('V+H');
    expect(setupStateLabel(['HAMMER', 'VOLCANO'])).toBe('V+H');
    expect(setupStateLabel(['VOLCANO', 'HAMMER'])).not.toBe('HAMMER');
  });

  it('no setup yields no label, and unsupported mixes stay neutral/empty', () => {
    expect(setupStateLabel([])).toBe('');
    // Unsupported combinations mirror the neutral yellow: no invented setup name.
    expect(setupStateLabel(['VOLCANO', 'FLOOR_BREAK'])).toBe('');
    expect(setupStateLabel(['HAMMER', 'FLOOR_BREAK'])).toBe('');
    expect(setupStateLabel(['VOLCANO', 'HAMMER', 'FLOOR_BREAK'])).toBe('');
  });
});
