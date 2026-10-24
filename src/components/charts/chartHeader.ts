/**
 * Paper Party — chart header hierarchy (pure, non-React)
 *
 * Visual hierarchy inside a chart panel header, decided as data so it can be tested:
 *
 *   AAPL · 1 MIN              [PRE 42]
 *   ^^^^^^^^^^^ dominant
 *                ^^^^^^^ quiet data / session status
 *
 * ONE COMPACT HEADER. Each chart used to stack two rows — the timeframe on one line and
 * `AAPL | NO SYMBOL | NO DATA | DERIVED FROM 1M` beneath it — so the timeframe was
 * printed twice per chart and a plumbing note competed with the one thing a trader
 * scans for. Now the timeframe (and the instrument, when there is one) is a single
 * headline, the honest data/session state is a quiet badge, and the provenance sentence
 * lives only in the badge tooltip.
 *
 * NOTHING IS REMOVED. Every string the old header rendered is still reachable: the
 * provenance note (`DERIVED FROM 1M` / `DAY SNAPSHOT` / `EXTENDED WHEN SUPPLIED`) and
 * the pre-market explanation are both carried verbatim in a badge `title`. `NO SYMBOL` is
 * not repeated per chart because the chart body already says `WAITING FOR SYMBOL`, and
 * the feed's real health (LIVE / DELAYED / STALE / ERROR / NO DATA) keeps its single
 * owner in the `CapabilityPill` rendered beside this badge.
 */

import { premarketBadgeText, type PremarketReport } from './premarket';

/** Canonical short labels for the three permanent charts. */
const SHORT_LABEL: Record<string, string> = {
  DAILY: 'DAILY',
  '10 MINUTE': '10 MIN',
  '1 MINUTE': '1 MIN',
};

export function shortTimeframeLabel(title: string): string {
  return SHORT_LABEL[title] ?? title;
}

export type BadgeTone = 'cyan' | 'muted' | 'empty';

export interface ChartHeaderBadge {
  id: string;
  label: string;
  tone: BadgeTone;
  /** Full explanation. Never empty — the label alone is not the whole fact. */
  title: string;
}

export interface ChartHeaderMeta {
  /** The dominant element: 'DAILY' / '10 MIN' / '1 MIN'. */
  headline: string;
  /** The instrument, when one is selected. Null when nothing is displayed. */
  symbol: string | null;
  /** Compact, quiet secondary facts. Never rendered as bare text in the header row. */
  badges: ChartHeaderBadge[];
}

/** ONE compact header per chart, matching the structure below:
 *
 * No symbol, nothing loaded:
 *   DAILY                      SESSION AGG
 *   10 MIN                     NO DATA
 *   1 MIN                      NO DATA
 *
 * With a symbol:
 *   AAPL · DAILY               [status badge] [feed pill]
 *   AAPL · 10 MIN              [status badge] [feed pill]
 *   AAPL · 1 MIN               [status badge] [feed pill]
 *
 * The `subtitle` (the provenance sentence) is tooltip-only: it is never a visible badge
 * label, never a second row of header text, and never a bare line in the header.
 *
 * `barCount` is the number of REAL bars actually loaded. It is the only thing that
 * separates "there is no pre-market in this series" (honest, and still worth saying when
 * bars exist) from "there is no series at all" (which the pre-market question does not
 * apply to).
 *
 * `supplyItem` is deliberately NOT consulted. Feed health has exactly one owner — the
 * `CapabilityPill` rendered beside this badge — so a broken feed can never be laundered
 * into ordinary-looking header copy.
 */
export function chartHeaderMeta(args: {
  title: string;
  subtitle: string;
  symbol: string;
  barCount: number;
  premarket: PremarketReport;
}): ChartHeaderMeta {
  const { title, subtitle, symbol, barCount, premarket: report } = args;
  const isDaily = title.toUpperCase().includes('DAILY');
  const hasSymbol = symbol.trim() !== '';

  // ONE line. The timeframe dominates; the instrument is folded into the same line
  // rather than owning a chip, a row, or a repeated ticker label of its own.
  const timeframe = shortTimeframeLabel(title);
  const headline = hasSymbol ? `${symbol.trim()} · ${timeframe}` : timeframe;

  const sessionTitle = isDaily
    ? 'A daily candle aggregates the whole trading day. There is no intraday pre-market segment to show at this timeframe.'
    : report.barCount > 0
      ? `${report.barCount} real pre-market bar(s) loaded for ${report.etDayKey} ET (04:00-09:30).`
      : `No pre-market bars in the loaded series for ${report.etDayKey || 'the latest day'} ET. The feed supplied none — none are synthesized.`;

  // `DERIVED FROM 1M` / `DAY SNAPSHOT` / `EXTENDED WHEN SUPPLIED` are real facts about how
  // the series was produced, but they are plumbing notes, not the thing a trader scans
  // the header for. They keep their exact wording — in the tooltip.
  const provenanceTitle = `${subtitle} — how this series is produced. ${sessionTitle}`;

  const badge: ChartHeaderBadge = isDaily
    ? { id: 'status', label: 'SESSION AGG', tone: 'muted', title: provenanceTitle }
    : barCount > 0
      ? {
          id: 'status',
          label: premarketBadgeText(report),
          tone: report.barCount > 0 ? 'cyan' : 'empty',
          title: provenanceTitle,
        }
      : {
          // No bars at all, so "NO PRE DATA" would be answering a question about a series
          // that does not exist. Say the honest thing about the series itself.
          id: 'status',
          label: 'NO DATA',
          tone: 'empty',
          title: `No ${timeframe} bars are loaded, so there is no series to inspect. ${provenanceTitle}`,
        };

  return {
    headline,
    // The instrument is part of `headline`; a separate chip would print it twice.
    symbol: null,
    badges: [badge],
  };
}