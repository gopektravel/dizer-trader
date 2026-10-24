/// <reference types="node" />
/**
 * REGRESSION COVER — exactly ONE key-level editor across the three charts.
 *
 * The reported bug: selecting a level opened an editor on DAILY, 10 MINUTE and 1 MINUTE at
 * once, because selection was per-chart state. The fix makes selection workspace-level; the
 * rule that decides which chart shows the editor is `chartOwnsLevelEditor`.
 */

import { describe, expect, it } from 'vitest';
import { chartOwnsLevelEditor } from '../levelEditorOwnership';

const owns = (
  selectedLevelId: string | null,
  selectedLevelOwner: string | null,
  chartOwner: string
) => chartOwnsLevelEditor({ selectedLevelId, selectedLevelOwner, chartOwner });

describe('chartOwnsLevelEditor', () => {
  it('the owner chart shows the editor', () => {
    expect(owns('lvl-1', '10 MINUTE', '10 MINUTE')).toBe(true);
  });

  it('every non-owner chart does NOT show the editor', () => {
    expect(owns('lvl-1', '10 MINUTE', 'DAILY')).toBe(false);
    expect(owns('lvl-1', '10 MINUTE', '1 MINUTE')).toBe(false);
  });

  it('across the three charts, exactly ONE owns the editor', () => {
    const charts = ['DAILY', '10 MINUTE', '1 MINUTE'];
    for (const owner of charts) {
      const owners = charts.filter((c) => owns('lvl-1', owner, c));
      expect(owners).toEqual([owner]);
    }
  });

  it('shows no editor anywhere when nothing is selected', () => {
    for (const c of ['DAILY', '10 MINUTE', '1 MINUTE']) {
      expect(owns(null, null, c)).toBe(false);
    }
  });

  it('a null id with a stale owner still shows nothing', () => {
    expect(owns(null, 'DAILY', 'DAILY')).toBe(false);
  });

  it('an unknown owner (owner chart unmounted) shows no editor', () => {
    for (const c of ['DAILY', '10 MINUTE', '1 MINUTE']) {
      expect(owns('lvl-1', 'GONE', c)).toBe(false);
    }
  });
});
