/**
 * Paper Party — SCENARIO CATALOG (SIMULATION).
 *
 * Every scenario here drives the REAL `PaperExecutionEngine` with scripted bars and quotes.
 * Nothing is mocked, imitated or stubbed: the engine, setup detection, stop processing, EOD
 * rule and risk gates are the production code. The only simulation is the INPUT (bars/quotes/
 * timestamps), which is explicitly labeled.
 */

import { atEtMinute, hammerBars, interestingCandleMinutes, BEARISH_CONFIRMATION } from '../paper/__tests__/fixtures';
import { hammerLevel, LEVEL_PRICE, FIRST_CANDLE } from '../paper/__tests__/positionHelpers';
import type { CandleBar } from '../types/marketData';
import type { Scenario } from './ScenarioLab';
import { ScenarioRunner } from './ScenarioLab';
import { SETUP_SCENARIOS } from './setupScenarios';

function hammerScenarioBars(): CandleBar[] {
  return hammerBars({
    firstMinute: FIRST_CANDLE,
    shapes: [
      { high: 100.5, close: 100.2 },
      { high: 100.45, close: 99.8 },
    ],
    levelPrice: LEVEL_PRICE,
    interestingMinutes: interestingCandleMinutes(FIRST_CANDLE + 2),
  });
}

const CONFIRMATIONS = new Map([['lvl-1', [BEARISH_CONFIRMATION]]]);

/** Scenario 1 — a qualifying Hammer opens a SHORT, then the stop takes it to flat. */
export const hammerEntryExitScenario: Scenario = {
  id: 'hammer-entry-exit',
  name: 'Hammer entry + full stop (SIMULATION)',
  description:
    'SIMULATION. A qualifying Hammer short opens on a scripted rejection, then price walks to ' +
    'the protective stop and the position is taken to flat. Verifies ENTRY -> FULL_STOP.',
  setup: (ctx) => {
    ctx.bars.push(...hammerScenarioBars());
    ctx.levels.push(hammerLevel('lvl-1'));
  },
  steps: [
    {
      label: 'Feed the breakout+rejection bars; engine opens the Hammer short.',
      atMs: atEtMinute(680),
      run: (engine, ctx) => {
        engine.evaluate({
          symbol: ctx.symbol,
          price: 99.8,
          atr: 0.2,
          vwap: null,
          bars: ctx.bars,
          armedLevels: ctx.levels,
          extraConfirmationsByLevel: CONFIRMATIONS,
          atMs: atEtMinute(680),
        });
      },
    },
    {
      label: 'Walk price to the farthest stop; position goes FLAT.',
      atMs: atEtMinute(681),
      run: (engine, ctx) => {
        const position = engine.getPosition(ctx.symbol);
        if (!position) return;
        const farthest = Math.max(...position.stops.filter((s) => s.active).map((s) => s.stopPrice));
        engine.onPrice({ symbol: ctx.symbol, price: farthest, atMs: atEtMinute(681) });
      },
    },
  ],
  expected: {
    eventKinds: ['ENTRY', 'FULL_STOP'],
    position: 'FLAT',
  },
};

/** Scenario 2 — stale feed refuses a new entry. */
export const staleFeedScenario: Scenario = {
  id: 'stale-feed-refusal',
  name: 'Stale feed refuses entry (SIMULATION)',
  description:
    'SIMULATION. A quote arrives already older than STALE_QUOTE_MS; the entry is refused with ' +
    'QUOTE_STALE and no position is opened.',
  setup: (ctx) => {
    ctx.bars.push(...hammerScenarioBars());
    ctx.levels.push(hammerLevel('lvl-1'));
  },
  steps: [
    {
      label: 'Feed stale bars; entry refused.',
      atMs: atEtMinute(680),
      run: (engine, ctx) => {
        engine.evaluate({
          symbol: ctx.symbol,
          price: 99.8,
          atr: 0.2,
          vwap: null,
          bars: ctx.bars,
          armedLevels: ctx.levels,
          extraConfirmationsByLevel: CONFIRMATIONS,
          atMs: atEtMinute(680),
          receivedAtMs: atEtMinute(680) - 120_000,
        });
      },
    },
  ],
  expected: {
    eventKinds: ['NO_TRADE'],
    position: 'FLAT',
    refusalReasonCodes: ['QUOTE_STALE'],
  },
};

/** Scenario 3 — EOD close at 16:00 New York. */
export const eodScenario: Scenario = {
  id: 'eod-close',
  name: 'EOD flatten at 16:00 ET (SIMULATION)',
  description:
    'SIMULATION. A position is opened, then checkEodDue is driven by the clock at 16:00 New ' +
    'York. The position is flattened with EOD_FLATTEN and no tick is required.',
  setup: (ctx) => {
    ctx.bars.push(...hammerScenarioBars());
    ctx.levels.push(hammerLevel('lvl-1'));
  },
  steps: [
    {
      label: 'Open the Hammer short.',
      atMs: atEtMinute(680),
      run: (engine, ctx) => {
        engine.evaluate({
          symbol: ctx.symbol,
          price: 99.8,
          atr: 0.2,
          vwap: null,
          bars: ctx.bars,
          armedLevels: ctx.levels,
          extraConfirmationsByLevel: CONFIRMATIONS,
          atMs: atEtMinute(680),
        });
      },
    },
    {
      label: 'Clock reaches 16:00 ET; EOD flatten runs with no tick.',
      atMs: atEtMinute(960),
      run: (engine) => {
        engine.checkEodDue(atEtMinute(960));
      },
    },
  ],
  expected: {
    eventKinds: ['ENTRY', 'EOD_FLATTEN'],
    position: 'FLAT',
  },
};

/**
 * The full catalog. The three original scenarios stay FIRST so existing callers that index
 * `ALL_SCENARIOS[0..2]` keep their meaning; the setup/risk scenarios are appended.
 */
export const ALL_SCENARIOS: readonly Scenario[] = [
  hammerEntryExitScenario,
  staleFeedScenario,
  eodScenario,
  ...SETUP_SCENARIOS,
];

export function runAllScenarios(fixedNowMs: number = atEtMinute(680)): {
  results: ReturnType<ScenarioRunner['result']>[];
  allPass: boolean;
} {
  const results = ALL_SCENARIOS.map((s) => {
    const r = new ScenarioRunner(s, fixedNowMs);
    r.runAll();
    return r.result();
  });
  return { results, allPass: results.every((r) => r.pass) };
}