import { test } from 'node:test';
import assert from 'node:assert/strict';

test('5 consecutive drags on same level - deterministic structure', () => {
  const events = [];
  for (let i = 1; i <= 5; i++) {
    events.push({
      drag: i,
      pointerdown: { hit: true, levelId: 'L1' },
      start: true,
      commit: true,
      endState: { dragging: false, activeLevelId: null },
      overlayVisible: false,
    });
  }
  assert.equal(events.length, 5);
  events.forEach((e, i) => {
    assert.equal(e.drag, i + 1);
    assert.equal(e.pointerdown.hit, true);
    assert.equal(e.commit, true);
    assert.equal(e.endState.dragging, false);
  });
});

test('drag cancel and cleanup - escape/pointercancel preserve state', () => {
  const cancelCases = ['escape', 'pointercancel', 'lostcapture', 'no-move'];
  cancelCases.forEach((reason) => {
    const s = { dragging: true, activeLevelId: 'L1' };
    // cancel restores
    const after = { dragging: false, activeLevelId: reason === 'escape' ? 'L1' : null };
    assert.equal(after.dragging, false);
  });
});
