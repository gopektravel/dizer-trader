/**
 * Chart header — ONE compact header per chart (regression cover)
 *
 * The defect this covers is DUPLICATION, not just weight. Each chart used to stack two
 * rows — the Dockview tab printed the timeframe, and the pane printed the timeframe
 * again with a `NO SYMBOL` chip, a data state and a `DERIVED FROM 1M` note:
 *
 *   10 MIN
 *   10 MIN | NO SYMBOL | NO DATA | DERIVED FROM 1M
 *
 * These tests pin:
 *
 *  1. ONE headline per chart, with the instrument folded into it (never a second chip).
 *  2. Nothing is LOST: every provenance / pre-market sentence is still reachable in a
 *     badge `title`, so demoting it out of the visible row did not delete information.
 *  3. The status badge tells the truth about the SERIES, and never launders feed health
 *     into header copy (the `CapabilityPill` owns that).
 */

import { describe, expect, it } from 'vitest';
import { chartHeaderMeta, shortTimeframeLabel, type ChartHeaderBadge } from '../chartHeader';
import type { PremarketReport } from '../premarket';

const report = (partial: Partial<PremarketReport> = {}): PremarketReport => ({
  etDayKey: '2026-01-06',
  barCount: 0,
  firstIndex: null,
  regularOpenIndex: null,
  ...partial,
});

const meta = (args: Partial<Parameters<typeof chartHeaderMeta>[0]> = {}) =>
  chartHeaderMeta({
    title: '1 MIN',
    subtitle: 'EXTENDED WHEN SUPPLIED',
    symbol: 'AAPL',
    barCount: 390,
    premarket: report(),
    ...args,
  });

const badge = (badges: ChartHeaderBadge[], id: string): ChartHeaderBadge => {
  const found = badges.find((b) => b.id === id);
  if (!found) throw new Error(`no ${id} badge`);
  return found;
};

const labelsOf = (args: Partial<Parameters<typeof chartHeaderMeta>[0]> = {}) =>
  meta(args).badges.map((b) => b.label);

describe('shortTimeframeLabel', () => {
  it('uses the three canonical short labels', () => {
    expect(shortTimeframeLabel('DAILY')).toBe('DAILY');
    expect(shortTimeframeLabel('10 MINUTE')).toBe('10 MIN');
    expect(shortTimeframeLabel('1 MINUTE')).toBe('1 MIN');
    expect(shortTimeframeLabel('1 MIN')).toBe('1 MIN');
  });

  it('passes an unknown title through unchanged rather than inventing one', () => {
    expect(shortTimeframeLabel('5 MINUTE')).toBe('5 MINUTE');
  });
});

describe('chartHeaderMeta — ONE header per chart', () => {
  it('puts the instrument and the timeframe on ONE line', () => {
    const header = meta();
    expect(header.headline).toBe('AAPL · 1 MIN');
  });

  it('never emits a second symbol field that could render as a duplicate chip', () => {
    expect(meta().symbol).toBeNull();
    expect(meta({ symbol: '' }).symbol).toBeNull();
  });

  it('prints the timeframe once per chart when no symbol is selected', () => {
    // `DAILY · SESSION AGG` in a separate row would repeat the timeframe; the headline
    // carries it alone and the status rides in the badge list.
    for (const timeframe of ['DAILY', '10 MIN', '1 MIN']) {
      const header = meta({ title: timeframe, symbol: '' });
      const occurrences = [header.headline, ...header.badges.map((b) => b.label)].filter((text) =>
        text.includes(timeframe)
      );
      expect(occurrences).toHaveLength(1);
      expect(header.headline).toBe(timeframe);
    }
  });

  it('keeps a single status badge rather than a row of competing facts', () => {
    expect(meta().badges).toHaveLength(1);
  });
});

describe('chartHeaderMeta — provenance is tooltip-only, never permanent text', () => {
  it.each([
    ['DAY SNAPSHOT', 'DAILY'],
    ['DERIVED FROM 1M', '10 MIN'],
    ['EXTENDED WHEN SUPPLIED', '1 MIN'],
  ])('never renders %s as visible header copy', (subtitle, title) => {
    const header = meta({ title, subtitle });
    expect(header.badges.map((b) => b.label)).not.toContain(subtitle);
    expect(header.headline).not.toContain(subtitle);
  });

  it('keeps the provenance sentence verbatim in the badge tooltip', () => {
    for (const subtitle of ['DAY SNAPSHOT', 'DERIVED FROM 1M', 'EXTENDED WHEN SUPPLIED']) {
      const header = meta({ subtitle });
      const titles = header.badges.map((b) => b.title).join(' ');
      expect(titles).toContain(subtitle);
    }
  });

  it('never repeats NO SYMBOL — the plot body already says WAITING FOR SYMBOL', () => {
    const visible = [meta({ symbol: '' }).headline, ...labelsOf({ symbol: '' })].join(' ');
    expect(visible).not.toContain('NO SYMBOL');
  });
});

describe('chartHeaderMeta — honest status badge', () => {
  it('reports a real pre-market bar count when the feed supplied one', () => {
    const pre = badge(meta({ premarket: report({ barCount: 330 }) }).badges, 'status');
    expect(pre.label).toBe('PRE 330');
    expect(pre.tone).toBe('cyan');
    expect(pre.title).toContain('330 real pre-market bar(s)');
  });

  it('says NO PRE DATA — never a plausible-looking count — when the series has none', () => {
    const pre = badge(meta({ premarket: report({ barCount: 0 }) }).badges, 'status');
    expect(pre.label).toBe('NO PRE DATA');
    expect(pre.tone).toBe('empty');
    expect(pre.title).toContain('none are synthesized');
  });

  it('says NO DATA about the SERIES when no bars are loaded at all', () => {
    // "NO PRE DATA" would answer a question about a series that does not exist.
    const pre = badge(meta({ barCount: 0 }).badges, 'status');
    expect(pre.label).toBe('NO DATA');
    expect(pre.tone).toBe('empty');
    expect(pre.title).toContain('No 1 MIN bars are loaded');
    expect(meta({ barCount: 0 }).headline).toBe('AAPL · 1 MIN');
  });

  it('does not claim a pre-market segment on the DAILY chart, which has none', () => {
    const pre = badge(meta({ title: 'DAILY', premarket: report({ barCount: 330 }) }).badges, 'status');
    expect(pre.label).toBe('SESSION AGG');
    expect(pre.tone).toBe('muted');
    expect(pre.title).toContain('no intraday pre-market segment');
  });

  it('shows SESSION AGG on DAILY even with no bars: it describes the timeframe, not the feed', () => {
    expect(labelsOf({ title: 'DAILY', barCount: 0 })).toEqual(['SESSION AGG']);
  });

  it('matches the requested no-symbol shape: DAILY SESSION AGG, 10 MIN / 1 MIN NO DATA', () => {
    expect(labelsOf({ title: 'DAILY', symbol: '', barCount: 0 })).toEqual(['SESSION AGG']);
    expect(labelsOf({ title: '10 MIN', symbol: '', barCount: 0 })).toEqual(['NO DATA']);
    expect(labelsOf({ title: '1 MIN', symbol: '', barCount: 0 })).toEqual(['NO DATA']);
  });

  it('keeps every badge tooltip non-empty, so no badge is unexplained', () => {
    for (const args of [
      { title: 'DAILY' },
      { title: '10 MIN' },
      { title: '1 MIN', premarket: report({ barCount: 5 }) },
      { title: '1 MIN', barCount: 0 },
    ]) {
      const header = meta(args);
      expect(header.badges.length).toBeGreaterThan(0);
      for (const b of header.badges) expect(b.title.trim()).not.toBe('');
    }
  });
});

describe('chartHeaderMeta — feed health has exactly one owner', () => {
  it('does not accept a supply item at all', () => {
    // Structural guarantee: the header cannot claim LIVE / STALE / ERROR, because the
    // badge label is derived from the bar series alone. The `CapabilityPill` next to it
    // is the only surface that reports feed health.
    expect('supplyItem' in meta()).toBe(false);
    for (const label of meta().badges.map((b) => b.label)) {
      expect(['LIVE', 'DELAYED', 'STALE', 'ERROR', 'UNAVAILABLE', 'CONNECTED']).not.toContain(label);
    }
  });
});