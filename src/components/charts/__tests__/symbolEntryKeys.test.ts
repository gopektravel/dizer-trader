/// <reference types="node" />
/**
 * REGRESSION COVER — workspace-level ticker entry.
 *
 * The native failure: charts showed WAITING FOR SYMBOL and typing did nothing, because the
 * keyboard listener lived inside `CandleChart`, which is NOT mounted while a chart shows
 * its empty state. The fix moved the listener to a workspace-level controller that is
 * always mounted. These tests pin the DECISION that controller makes, including the two
 * rules that matter most:
 *
 *   - entry starts on a LETTER only, so the chart's `-`/`=`/`0`/`+` price-scale hotkeys are
 *     never stolen to begin a ticker;
 *   - an editable field wins, so the key-level inspector and data drawer keep their typing.
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_SYMBOL_LENGTH,
  appendToSymbol,
  backspaceSymbol,
  isEditableTarget,
  symbolEntryKeyAction,
  type SymbolEntryKeyInput,
} from '../symbolEntryKeys';

const key = (over: Partial<SymbolEntryKeyInput>): SymbolEntryKeyInput => ({
  key: '',
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  active: false,
  current: '',
  editableTarget: false,
  ...over,
});

describe('symbol entry — starting an entry', () => {
  it('opens on a letter and seeds it with that letter (uppercased)', () => {
    expect(symbolEntryKeyAction(key({ key: 'n' }))).toEqual({
      type: 'open',
      initial: 'N',
      viaShortcut: false,
    });
  });

  it('does NOT start on a digit, dot or dash, so price-scale hotkeys survive', () => {
    for (const k of ['0', '1', '9', '.', '-', '=']) {
      expect(symbolEntryKeyAction(key({ key: k }))).toEqual({ type: 'ignore' });
    }
  });

  it('does not start on Enter, Escape or Backspace when idle', () => {
    for (const k of ['Enter', 'Escape', 'Backspace', 'Tab', 'ArrowUp']) {
      expect(symbolEntryKeyAction(key({ key: k }))).toEqual({ type: 'ignore' });
    }
  });
});

describe('symbol entry — Ctrl/Cmd+K fallback', () => {
  it('opens from anywhere when idle', () => {
    expect(symbolEntryKeyAction(key({ key: 'k', ctrlKey: true }))).toEqual({
      type: 'open',
      initial: '',
      viaShortcut: true,
    });
    expect(symbolEntryKeyAction(key({ key: 'K', metaKey: true }))).toEqual({
      type: 'open',
      initial: '',
      viaShortcut: true,
    });
  });

  it('is ignored when already open', () => {
    expect(symbolEntryKeyAction(key({ key: 'k', ctrlKey: true, active: true, current: 'NV' }))).toEqual({
      type: 'ignore',
    });
  });

  it('ignores other Ctrl/Alt/Meta chords', () => {
    for (const chord of [
      { key: 'a', ctrlKey: true },
      { key: 'r', metaKey: true },
      { key: 'x', altKey: true },
    ]) {
      expect(symbolEntryKeyAction(key(chord))).toEqual({ type: 'ignore' });
    }
  });
});

describe('symbol entry — an editable field owns every key', () => {
  it('ignores a letter, Enter, Escape, Backspace and Ctrl+K in an input', () => {
    for (const k of ['n', 'Enter', 'Escape', 'Backspace', 'k']) {
      expect(symbolEntryKeyAction(key({ key: k, editableTarget: true, active: true, current: 'AB' }))).toEqual({
        type: 'ignore',
      });
    }
    expect(symbolEntryKeyAction(key({ key: 'k', ctrlKey: true, editableTarget: true }))).toEqual({
      type: 'ignore',
    });
  });

  it('classifies input/textarea/select/contenteditable as editable', () => {
    const input = { tagName: 'INPUT', isContentEditable: false } as unknown as HTMLElement;
    const textarea = { tagName: 'TEXTAREA', isContentEditable: false } as unknown as HTMLElement;
    const select = { tagName: 'SELECT', isContentEditable: false } as unknown as HTMLElement;
    const editable = { tagName: 'DIV', isContentEditable: true } as unknown as HTMLElement;
    const div = { tagName: 'DIV', isContentEditable: false } as unknown as HTMLElement;
    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(select)).toBe(true);
    expect(isEditableTarget(editable)).toBe(true);
    expect(isEditableTarget(div)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe('symbol entry — editing an open entry', () => {
  it('appends letters, digits, dot and dash (BRK.B, RDS-A)', () => {
    expect(symbolEntryKeyAction(key({ key: 'v', active: true, current: 'N' }))).toEqual({ type: 'append', char: 'V' });
    expect(symbolEntryKeyAction(key({ key: '5', active: true, current: 'NV' }))).toEqual({ type: 'append', char: '5' });
    expect(symbolEntryKeyAction(key({ key: '.', active: true, current: 'BRK' }))).toEqual({ type: 'append', char: '.' });
    expect(symbolEntryKeyAction(key({ key: '-', active: true, current: 'RDS' }))).toEqual({ type: 'append', char: '-' });
  });

  it('ignores symbols that are not part of a ticker', () => {
    for (const k of ['+', '=', '/', ' ', ',']) {
      expect(symbolEntryKeyAction(key({ key: k, active: true, current: 'NV' }))).toEqual({ type: 'ignore' });
    }
  });

  it('backspaces', () => {
    expect(symbolEntryKeyAction(key({ key: 'Backspace', active: true, current: 'NVD' }))).toEqual({ type: 'backspace' });
  });

  it('cancels on Escape', () => {
    expect(symbolEntryKeyAction(key({ key: 'Escape', active: true, current: 'NV' }))).toEqual({ type: 'cancel' });
  });

  it('submits on Enter, uppercased and trimmed', () => {
    expect(symbolEntryKeyAction(key({ key: 'Enter', active: true, current: ' nvda ' }))).toEqual({
      type: 'submit',
      value: 'NVDA',
    });
  });
});

describe('symbol entry — text helpers', () => {
  it('bounds the length', () => {
    expect(appendToSymbol('ABCDEFGHIJ', 'K')).toBe('ABCDEFGHIJ');
    expect(appendToSymbol('NVDA', 'X')).toBe('NVDAX');
    expect('ABCDEFGHIJ'.length).toBe(MAX_SYMBOL_LENGTH);
  });

  it('backspaces the last character, or stays empty', () => {
    expect(backspaceSymbol('NVD')).toBe('NV');
    expect(backspaceSymbol('')).toBe('');
  });
});
