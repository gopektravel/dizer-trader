/**
 * Paper Party — SETUP-STATE COLOURS (presentation only, pure, non-trading)
 *
 * ONE key level carries ONE setup-state colour, derived from the SET of setups it permits.
 * There are exactly FIVE supported states:
 *
 *   no setup            -> YELLOW #FFD51F
 *   Volcano only        -> GREEN  #22C55E
 *   Hammer only         -> PURPLE #A855F7
 *   Floor Break only    -> RED    #EF4444
 *   Volcano + Hammer    -> BLUE   #3B82F6
 *
 * An UNSUPPORTED combination — anything outside those five, e.g. Volcano + Floor Break — is
 * NEVER given an invented colour. It falls back to the neutral no-setup YELLOW, so the UI
 * never claims a state that has no agreed meaning.
 *
 * THE COLOUR DOES NOT DEPEND ON ARMED/DISARMED. A disarmed level keeps the colour its setups
 * assign; the indicator must not lose its identity merely because the level was disarmed.
 * Armed vs disarmed is a SEPARATE signal, carried by the level's own line styling (the stroke
 * dash), so the two signals never contradict each other.
 *
 * This module knows nothing about how a setup is detected, whether it qualifies, or what an
 * entry is. It maps a permission set to a colour and nothing else.
 */

/** The five supported setup-state colours (the neutral being no-setup yellow). */
export const SETUP_STATE_YELLOW = '#FFD51F'; // no setup — or an unsupported combination
export const SETUP_STATE_GREEN = '#22C55E'; // Volcano only
export const SETUP_STATE_PURPLE = '#A855F7'; // Hammer only
export const SETUP_STATE_RED = '#EF4444'; // Floor Break only
export const SETUP_STATE_BLUE = '#3B82F6'; // Volcano + Hammer

/**
 * Map a level's setup permission to ONE of the five setup-state colours.
 *
 * The colour depends ONLY on the setup set — NOT on armed/disarmed, which is communicated by
 * separate line styling.
 *
 * - one of the five supported combinations    -> that state's colour
 * - everything else (incl. empty / other mix) -> YELLOW (neutral; never invented)
 */
export function setupStateColor(permission: readonly string[]): string {
  const hasVolcano = permission.includes('VOLCANO');
  const hasHammer = permission.includes('HAMMER');
  const hasFloorBreak = permission.includes('FLOOR_BREAK');
  if (hasVolcano && hasHammer && !hasFloorBreak) return SETUP_STATE_BLUE;
  if (hasVolcano && !hasHammer && !hasFloorBreak) return SETUP_STATE_GREEN;
  if (!hasVolcano && hasHammer && !hasFloorBreak) return SETUP_STATE_PURPLE;
  if (!hasVolcano && !hasHammer && hasFloorBreak) return SETUP_STATE_RED;
  return SETUP_STATE_YELLOW;
}

/**
 * Map a level's setup permission to a compact, correct label.
 * Mirrors the five-state system; the single source of truth for display text.
 */
export function setupStateLabel(permission: readonly string[]): string {
  const hasVolcano = permission.includes('VOLCANO');
  const hasHammer = permission.includes('HAMMER');
  const hasFloorBreak = permission.includes('FLOOR_BREAK');
  if (hasVolcano && hasHammer && !hasFloorBreak) return 'V+H';
  if (hasVolcano && !hasHammer && !hasFloorBreak) return 'VOLCANO';
  if (!hasVolcano && hasHammer && !hasFloorBreak) return 'HAMMER';
  if (!hasVolcano && !hasHammer && hasFloorBreak) return 'FLOOR';
  if (permission.length === 0) return '';
  // Unsupported combinations: neutral — no setup name, mirroring yellow
  return '';
}
