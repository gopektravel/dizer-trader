/**
 * Paper Party — system footer (presentational)
 *
 * One compact, persistent line at the very bottom of the window:
 *
 *   RTH | CLOSES IN 05:12:28 | DATA LIVE            10:47:32 ET
 *
 * All of the arithmetic and every honesty rule live in the pure `footerStatus.ts`; this
 * component only renders. It re-renders once a second for the clock, which is cheap
 * because it sits below the dock and holds no subscriptions of its own.
 *
 * FOOTER FOCUS: TIME + SESSION (interface cleanup pass). The per-capability indicators
 * (L1 / L2 / T&S / BARS) that used to sit bottom-right are GONE — they duplicate the
 * capability chips in the top DATA control, and the footer's job is the clock. The
 * overall DATA health stays as one quiet cell, and the per-capability breakdown is still
 * in its tooltip.
 *
 * EXTREMELY COMPACT BY DESIGN: a single row of ~9px mono text. It must not steal
 * meaningful chart space, so nothing here wraps and nothing here grows.
 */

import React, { useEffect, useState } from 'react';
import { compileHolidays, sessionFor, type SessionSnapshot } from '../../indicators/session';
import type { CapabilitySupply } from '../../types/marketData';
import { dataStatus, footerSnapshot, type FooterDataStatus } from './footerStatus';

const HOLIDAYS = compileHolidays();
const SESSION_OPTIONS = { timeZone: 'America/New_York', holidays: HOLIDAYS } as const;

/**
 * The SAME classifier the indicators and chart shading use. Eastern is authoritative and
 * DST is handled by that engine, so this footer can never disagree with the charts about
 * what session it is.
 */
export function sessionSnapshotFor(nowMs: number = Date.now()): SessionSnapshot {
  return sessionFor(nowMs, SESSION_OPTIONS);
}

export const SystemFooter: React.FC<{ supply: readonly CapabilitySupply[] }> = ({ supply }) => {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const snapshot = footerSnapshot(nowMs, sessionSnapshotFor(nowMs));
  const data: FooterDataStatus = dataStatus(supply, {
    nowMs,
    marketOpen: snapshot.phase !== 'CLOSED',
  });

  return (
    <footer className="sys-footer" aria-label="System status">
      <span
        className={`sys-footer-cell sys-footer-phase phase-${snapshot.phase.toLowerCase()}`}
        title={`US equity session: ${snapshot.phaseLabel}${snapshot.dayNote ? ` · ${snapshot.dayNote}` : ''}`}
      >
        {snapshot.phaseLabel}
        {snapshot.dayNote ? <span className="sys-footer-day"> {snapshot.dayNote}</span> : null}
      </span>

      <span className="sys-footer-sep" aria-hidden="true">|</span>

      {snapshot.nextEvent && snapshot.countdown ? (
        <span
          className="sys-footer-cell sys-footer-countdown"
          title={`${snapshot.nextEvent.label.replace(' IN', '')} at ${new Date(snapshot.nextEvent.atMs).toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} ET (${snapshot.nextEvent.dayLabel})`}
        >
          {snapshot.nextEvent.label} {snapshot.countdown}
          {snapshot.nextEvent.dayLabel !== 'TODAY' ? (
            <span className="sys-footer-day"> {snapshot.nextEvent.dayLabel}</span>
          ) : null}
        </span>
      ) : (
        <span className="sys-footer-cell sys-footer-countdown sys-footer-none">NO UPCOMING SESSION</span>
      )}

      <span className="sys-footer-sep" aria-hidden="true">|</span>

      {/* ONE overall DATA health cell. The per-capability breakdown is in the tooltip —
          the permanent L1/L2/T&S/BARS chips are deliberately not repeated here. Beta 0.1.8:
          the word is the richer market level (LIVE / DELAYED / STALE / CACHED / DISCONNECTED)
          so a delayed feed and held data are distinguished from a real disconnection. */}
      <span className="sys-footer-cell sys-footer-data" title={data.detail}>
        <span className={`sys-footer-dot tone-${data.tone}`} aria-hidden="true" />
        DATA {data.marketLabel}
      </span>

      {/* The ET clock is the footer's anchor, right-aligned. America/New_York and DST are
          handled by the same session engine that classifies the phase above. */}
      <span
        className="sys-footer-cell sys-footer-clock"
        title="Current US market time (Eastern)"
      >
        {snapshot.clock}
        <span className="sys-footer-tz"> ET</span>
      </span>
    </footer>
  );
};