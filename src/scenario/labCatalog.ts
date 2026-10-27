/**
 * Paper Party — SCENARIO LAB CATALOG.
 *
 * Single source of truth for the built-in scenarios.
 * Used by the unified ScenarioLabPanel for navigation and loading.
 */

import type { Scenario } from './ScenarioLab';
import { ALL_SCENARIOS as GENERIC_SCENARIOS } from './scenarios';
import { SETUP_SCENARIOS } from './setupScenarios';

export type LabScenarioKind = 'visual' | 'generic' | 'replay';

export interface LabScenarioOption {
  readonly id: string;
  readonly name: string;
  readonly summary: string; // 1-2 sentences, plain language
  readonly kind: LabScenarioKind;
  /** Honest capability: 'chart' = visual candlestick replay, 'steps' = step-by-step only */
  readonly replay: 'chart' | 'steps';
}

/**
 * The visual scenarios plus every engine-replay scenario.
 * - add-limit: visual, chart-driven replay (Hammer entry → DOUBLE → VWAP add → refused third add)
 * - hammer01: visual, chart-driven replay (Hammer short → 50% TP at +4 ATR → remainder stopped)
 * - hammer02: visual, chart-driven replay (Hammer short → no take profit → two protective stops → FLAT)
 * - hammer-entry-exit / stale-feed-refusal / eod-close: generic, scripted steps
 * - setup + shared risk scenarios: generic, scripted steps (see `setupScenarios.ts`)
 */
const VISUAL_SCENARIOS: readonly LabScenarioOption[] = [
  {
    id: 'add-limit',
    name: 'Add Limit (visual)',
    summary: 'Shows a Hammer short entry, two successful adds via DOUBLE and VWAP, then a refused third add — with live chart, markers, position and risk.',
    kind: 'visual',
    replay: 'chart',
  },
  {
    id: 'hammer01',
    name: 'Hammer 01 (visual)',
    summary: 'Opens a Hammer short, takes 50% profit at +4 ATR, then the reversal stops out the remainder — full entry-to-exit replay.',
    kind: 'visual',
    replay: 'chart',
  },
  {
    id: 'hammer02',
    name: 'Hammer 02 — losing trade (visual)',
    summary:
      'Opens a Hammer short, never reaches +4 ATR, reverses and is closed by both protective stops — FLAT at a realized loss, with planned risk vs actual stop risk and R shown live.',
    kind: 'visual',
    replay: 'chart',
  },
  {
    id: 'hammer-entry-exit',
    name: 'Hammer entry + full stop',
    summary: 'Opens a qualifying Hammer short, then walks price to the farthest stop so the position is taken to FLAT.',
    kind: 'generic',
    replay: 'steps',
  },
  {
    id: 'stale-feed-refusal',
    name: 'Stale feed refusal',
    summary: 'Submits a quote older than STALE_QUOTE_MS; the engine refuses the entry with QUOTE_STALE and no position opens.',
    kind: 'generic',
    replay: 'steps',
  },
  {
    id: 'eod-close',
    name: 'EOD flatten at 16:00 ET',
    summary: 'Opens a Hammer short, then the clock reaches 16:00 New York and the engine flattens the position with EOD_FLATTEN — no tick required.',
    kind: 'generic',
    replay: 'steps',
  },
];

/**
 * Setup + shared-risk scenarios (Volcano, Hammer, Floor Break and the common exit rules).
 * Each one already carries a plain-language `description`, which becomes the catalog summary.
 */
const SETUP_LAB_SCENARIOS: readonly LabScenarioOption[] = SETUP_SCENARIOS.map((s) => ({
  id: s.id,
  name: s.name,
  summary: s.description,
  kind: 'generic',
  replay: 'steps',
}));

export const LAB_SCENARIOS: readonly LabScenarioOption[] = [
  {
    id: 'session-replay',
    name: 'Historical session replay',
    summary:
      'Steps the real engine through a genuine historical SPY session (390 real 1-minute bars), one closed bar at a time — play, pause, speed, chart progression and trade-event inspection. Isolated, deterministic, no live providers.',
    kind: 'replay',
    replay: 'chart',
  },
  ...VISUAL_SCENARIOS,
  ...SETUP_LAB_SCENARIOS,
];

/**
 * Get the Scenario object for a generic scenario id.
 */
export function getGenericScenario(id: string): Scenario {
  const s = GENERIC_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`Unknown generic scenario: ${id}`);
  return s;
}

/**
 * Default visual params for the add-limit scenario (re-exported for the panel).
 */
export { DEFAULT_VISUAL_PARAMS, type VisualParams } from './visualAddLimit';

/**
 * Default visual params for the hammer01 scenario (re-exported for the panel).
 */
export { DEFAULT_HAMMER01_PARAMS, type Hammer01Params } from './hammer01';

/**
 * Default visual params for the hammer02 scenario (re-exported for the panel).
 */
export { DEFAULT_HAMMER02_PARAMS, type Hammer02Params } from './hammer02';