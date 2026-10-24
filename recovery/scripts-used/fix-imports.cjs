const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Fix the imports - keep only what's used
const newImports = `import { etDayKey } from '../indicators/session';
import {
  computePaperAtr,
  explainMissingAtr,
  type PaperAtr,
} from './atr';
import {
  DEFAULT_DERIVED_CONFIRMATION_SETTINGS,
  type DerivedConfirmationSettings,
  type Level2Snapshot,
  type TapePrint,
} from './confirmations';
import {
  HammerWindowTracker,
} from './hammerWindow';
import {
  reconcileStops,
} from './stops';
import {
  currentRUsd,
} from './sizing';
import {
  type SetupSignal,
} from './setups';
import {
  DEFAULT_TIME_RULE_SETTINGS,
  type TimeRuleSettings,
} from './timeRules';
import type { CandleBar } from '../types/marketData';
import type { KeyLevel } from '../universe/keyLevels';
import type {
  Confirmation,
  Direction,
  ExecutionEvent,
  HammerAttemptState,
  PositionLot,
  StopLeg,
  TickerPosition,
  TradeSequence,
} from './types';`;

// Find the imports section and replace it
const importStart = content.indexOf('import { etDayKey }');
const importEnd = content.indexOf('} from \'./types\';') + '} from \'./types\';'.length;

if (importStart >= 0 && importEnd > importStart) {
    content = content.slice(0, importStart) + newImports + '\n\n' + content.slice(importEnd);
    fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
    console.log('Fixed imports');
} else {
    console.log('Could not find imports section');
}