/**
 * Paper Party — single key-level editor ownership (pure, non-React)
 *
 * The reported bug: the SAME key level could show an editor on DAILY, 10 MINUTE and
 * 1 MINUTE simultaneously, because each `CandleChart` owned its own `selectedLevelId`.
 *
 * The fix makes selection workspace-level: one `selectedLevelId` (shared, so the line is
 * highlighted on every chart) and one `selectedLevelOwner` (the chart the user selected
 * on). A chart renders the editor ONLY when it is the owner.
 *
 * This module is the whole rule, extracted so it is unit-testable without a DOM and so the
 * component stays a thin consumer. `chartOwner` is a chart's stable identity (its timeframe
 * label: 'DAILY' / '10 MINUTE' / '1 MINUTE').
 */

export interface LevelEditorOwnershipInput {
  /** The workspace's single selected level id, or null when nothing is selected. */
  selectedLevelId: string | null;
  /** Which chart owns the open editor, or null when no editor is open. */
  selectedLevelOwner: string | null;
  /** This chart's own identity. */
  chartOwner: string;
}

/**
 * Does THIS chart render the editor?
 *
 * True only when a level is selected AND this chart is the recorded owner. Every other
 * chart still highlights the selected line (it reads the shared `selectedLevelId`) but
 * renders no editor.
 */
export function chartOwnsLevelEditor(input: LevelEditorOwnershipInput): boolean {
  return input.selectedLevelId !== null && input.selectedLevelOwner === input.chartOwner;
}
