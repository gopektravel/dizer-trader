#!/usr/bin/env node
/**
 * Paper Party — PRE / RTH / ATH session verifier.
 *
 * Reads a captured Tauri trace log (the `rtLog` -> `debug_log` -> `eprintln!` boundary
 * stream) and decides, per U.S. session window, whether the market-data pipeline was
 * actually proven end-to-end during that window.
 *
 * WHY A SEPARATE TOOL
 * -------------------
 * The app already records what matters: `boundary-8.series_write` carries per-session
 * bar-bucket counts (`pm= rth= ah=`), `boundary-7.intraday_coverage` carries
 * `complete(PRE/RTH/ATH)`, and `boundary-10.l2_provider` carries the raw book shape.
 * What was missing was a way to READ those across a whole run and turn them into a
 * per-session verdict. That is this file, so a session can be verified the moment it
 * opens instead of by hand afterwards.
 *
 * HONESTY RULES (deliberate, not negotiable)
 * ------------------------------------------
 *  1. A session with no observed traffic is reported `PENDING LIVE SESSION`. It is
 *     never `PASS`. Absence of evidence is not evidence of correctness.
 *  2. A session is `PASS` only when every REQUIRED check for that window has real
 *     non-zero evidence in the log.
 *  3. Checks that cannot be answered from a trace at all (per-bucket VWAP) are reported
 *     as `NOT OBSERVABLE IN TRACE` and are listed separately. They are excluded from the
 *     PASS arithmetic so they cannot deadlock it, but they are never counted as satisfied:
 *     a window reported PASS always prints the outstanding items that still need a live
 *     numeric readback.
 *  4. Nothing is inferred from mock, fixture, or prior-session data.
 *
 * USAGE
 *   node tools/session-verify.mjs <trace.log> [--json] [--symbols AAPL,MSFT]
 *
 * SESSION WINDOWS (America/New_York, ET)
 *   PRE   04:00-09:30   RTH 09:30-16:00   ATH 16:00-20:00   CLOSED 20:00-04:00
 */

import { readFileSync } from 'node:fs';

const SESSIONS = {
  PRE: { label: 'PRE  04:00-09:30 ET', startMin: 4 * 60, endMin: 9 * 60 + 30 },
  RTH: { label: 'RTH  09:30-16:00 ET', startMin: 9 * 60 + 30, endMin: 16 * 60 },
  ATH: { label: 'ATH  16:00-20:00 ET', startMin: 16 * 60, endMin: 20 * 60 },
};

/** Bucket an ET wall-clock minute-of-day into a session key. */
function sessionOfEtMinutes(min) {
  if (min >= SESSIONS.PRE.startMin && min < SESSIONS.PRE.endMin) return 'PRE';
  if (min >= SESSIONS.RTH.startMin && min < SESSIONS.RTH.endMin) return 'RTH';
  if (min >= SESSIONS.ATH.startMin && min < SESSIONS.ATH.endMin) return 'ATH';
  return 'CLOSED';
}

const etParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** Convert any timestamp to { session, etText }. Unparseable input -> CLOSED/unknown. */
function toEt(input) {
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(etParts.formatToParts(d).map((x) => [x.type, x.value]));
  const hour = Number(p.hour) % 24; // en-US hour12:false can emit "24" at midnight
  const minute = Number(p.minute);
  const etText = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ET`;
  return { session: sessionOfEtMinutes(hour * 60 + minute), etText, day: `${p.year}-${p.month}-${p.day}` };
}

/** Pull `key=value` fields out of a boundary log line.
 *
 *  Keys may contain parentheses and slashes: the coverage probe reports session
 *  completeness as `complete(PRE/RTH/ATH)=40/120/40`, and a key pattern that rejects
 *  `()` silently drops the one field that says whether a session is actually complete.
 */
function fields(line) {
  const out = {};
  for (const m of line.matchAll(/([A-Za-z_][A-Za-z0-9_()/]*)=([^\s]+)/g)) {
    if (!(m[1] in out)) out[m[1]] = m[2];
  }
  return out;
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// --------------------------------------------------------------------------------------
// Per-symbol accumulation
// --------------------------------------------------------------------------------------
function newSym() {
  return {
    // Peak per-session bar-bucket counts ever written to the store (series_write).
    peakBars: { PRE: 0, RTH: 0, ATH: 0 },
    // Peak `complete(PRE/RTH/ATH)` reported by the coverage probe.
    completeBars: { PRE: 0, RTH: 0, ATH: 0 },
    // Distinct days observed with at least one bar in that bucket.
    days: { PRE: new Set(), RTH: new Set(), ATH: new Set() },
    tradesBySession: { PRE: 0, RTH: 0, ATH: 0 },
    l2BySession: { PRE: { n: 0, crossed: 0 }, RTH: { n: 0, crossed: 0 }, ATH: { n: 0, crossed: 0 } },
    canonicalSources: new Set(),
    // Providers whose rows reached the canonical store, per session bucket presence.
    anyChartInput: 0,
    anyChartUpdate: 0,
    anyChartAppend: 0,
    anyUiSummary: 0,
    anyL1Ui: 0,
    anyTsUi: 0,
    vwapMentions: 0,
  };
}

function analyse(text) {
  const syms = new Map();
  const get = (s) => {
    if (!syms.has(s)) syms.set(s, newSym());
    return syms.get(s);
  };
  const globalCounters = {
    decodeFailed: 0,
    moomooState: {},
    staleRecovery: 0,
    resub: 0,
    alpacaCanonical: 0,
    feedRejected: 0,
    intradayCoverageLines: 0,
    triedProviders: new Set(),
  };
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    // ---- store writes: the canonical series actually held by the chart's data layer ----
    let m = line.match(/\[boundary-8\.series_write\]\s+(\S+)\s+(.*)$/);
    if (m) {
      const sym = m[1];
      const f = fields(m[2]);
      const s = get(sym);
      for (const [k, bucket] of [
        ['pm', 'PRE'],
        ['rth', 'RTH'],
        ['ah', 'ATH'],
      ]) {
        if (f[k] !== undefined) {
          s.peakBars[bucket] = Math.max(s.peakBars[bucket], num(f[k]));
          if (num(f[k]) > 0 && f.latest) {
            const et = toEt(f.latest);
            if (et) s.days[bucket].add(et.day);
          }
        }
      }
      // The SOURCE is the provider that actually supplied the canonical series.
      if (f.source && f.source !== 'NONE') s.canonicalSources.add(f.source);
      if (f.source && /alpaca/i.test(f.source)) globalCounters.alpacaCanonical += 1;
      continue;
    }

    // ---- coverage probe: completeness per session bucket ----
    m = line.match(/\[boundary-7\.intraday_coverage\]\s+(\S+)\s+(.*)$/);
    if (m) {
      const sym = m[1];
      const f = fields(m[2]);
      const s = get(sym);
      globalCounters.intradayCoverageLines += 1;
      if (f.tried) f.tried.split(',').forEach((t) => t && globalCounters.triedProviders.add(t));
      const c = f['complete(PRE/RTH/ATH)'];
      if (c) {
        const [p, r, a] = c.split('/').map(num);
        s.completeBars.PRE = Math.max(s.completeBars.PRE, p);
        s.completeBars.RTH = Math.max(s.completeBars.RTH, r);
        s.completeBars.ATH = Math.max(s.completeBars.ATH, a);
      }
      continue;
    }

    // ---- live prints: bucketed by the PRINT's own timestamp, not the log's ----
    m = line.match(/\[boundary-live\.trade\]\s+(\S+)\s+(.*)$/);
    if (m) {
      const sym = m[1];
      const f = fields(m[2]);
      const s = get(sym);
      if (f.source && f.source !== 'NONE') s.canonicalSources.add(f.source);
      if (f.source && /alpaca/i.test(f.source)) globalCounters.alpacaCanonical += 1;
      const et = f.ts ? toEt(f.ts) : null;
      if (et && et.session in s.tradesBySession) s.tradesBySession[et.session] += num(f.prints) || 1;
      continue;
    }

    // ---- raw L2 book shape (the crossed-book check) ----
    m = line.match(/\[boundary-10\.l2_provider\]\s+(.*)$/);
    if (m) {
      const f = fields(m[1]);
      const s = get(f.sym);
      const et = f.provider_ts ? toEt(f.provider_ts) : null;
      const bucket = et ? et.session : null;
      if (bucket && bucket in s.l2BySession) {
        s.l2BySession[bucket].n += 1;
        if (f.crossed === 'true') s.l2BySession[bucket].crossed += 1;
      }
      continue;
    }

    // ---- the chart half of the chain (absent unless a symbol is selected) ----
    m = line.match(/\[boundary-(8|9)\.(chart_input|chart_update|chart_append|ui_summary|l1_ui|ts_ui)\]/);
    if (m) {
      const which = m[2];
      for (const s of syms.values()) {
        if (which === 'chart_input') s.anyChartInput += 1;
        if (which === 'chart_update') s.anyChartUpdate += 1;
        if (which === 'chart_append') s.anyChartAppend += 1;
        if (which === 'ui_summary') s.anyUiSummary += 1;
        if (which === 'l1_ui') s.anyL1Ui += 1;
        if (which === 'ts_ui') s.anyTsUi += 1;
      }
      continue;
    }

    // ---- feed gate / health counters ----
    if (/\[boundary-feed\.rejected\]/.test(line)) globalCounters.feedRejected += 1;
    if (/\[boundary-live\.stale_recovery\]/.test(line)) globalCounters.staleRecovery += 1;
    if (/\[boundary-live\.moomoo_resub\]/.test(line)) {
      globalCounters.resub += 1;
      const mm = line.match(/restored\s+(\d+)\/(\d+)\s+quotes,\s+(\d+)\/(\d+)\s+bars,\s+(\d+)\/(\d+)\s+depth/);
      if (mm) {
        const [q, qw, b, bw, d, dw] = mm.slice(1).map(num);
        if (q < qw || b < bw || d < dw) globalCounters.resub += 0; // counted as a partial below
        globalCounters.partialResub = (globalCounters.partialResub ?? 0) + (q < qw || b < bw || d < dw ? 1 : 0);
      }
    }
    if (/\[boundary-live\.moomoo_state\]/.test(line)) {
      const st = line.match(/moomoo_state\]\s+([A-Z_ ]+?)(?:\s|$)/);
      if (st) globalCounters.moomooState[st[1].trim()] = (globalCounters.moomooState[st[1].trim()] ?? 0) + 1;
    }
    if (/decode_failed/.test(line)) globalCounters.decodeFailed += 1;
  }

  return { syms, globalCounters, totalLines: lines.length };
}

// --------------------------------------------------------------------------------------
// Verdicts
// --------------------------------------------------------------------------------------
const PASS = 'PASS';
const PARTIAL = 'PARTIAL';
const PENDING = 'PENDING LIVE SESSION';
const NOT_OBSERVABLE = 'NOT OBSERVABLE IN TRACE';

function check(status, name, detail) {
  return { status, name, detail };
}

function sessionVerdict(key, syms) {
  const checks = [];
  const bucket = key;

  // 1. Bars actually held in the store for this window.
  const withBars = [...syms.entries()].filter(([, s]) => s.peakBars[bucket] > 0);
  checks.push(
    withBars.length > 0
      ? check(PASS, `store holds ${bucket} bars`, withBars.map(([k, s]) => `${k}=${s.peakBars[bucket]}`).join(' '))
      : check(PENDING, `store holds ${bucket} bars`, 'no series_write reported a non-zero bucket count for this window')
  );

  // 2. Any live print in this window (bucketed by the print's own timestamp).
  const printCount = [...syms.values()].reduce((a, s) => a + s.tradesBySession[bucket], 0);
  checks.push(
    printCount > 0
      ? check(PASS, `live prints in ${bucket}`, `${printCount} print(s) timestamped inside the window`)
      : check(PENDING, `live prints in ${bucket}`, 'no print carried a timestamp inside this window')
  );

  // 3. L2 book shape in this window, and never crossed.
  const l2 = [...syms.values()].reduce(
    (a, s) => ({ n: a.n + s.l2BySession[bucket].n, crossed: a.crossed + s.l2BySession[bucket].crossed }),
    { n: 0, crossed: 0 }
  );
  checks.push(
    l2.n === 0
      ? check(PENDING, `L2 book uncrossed in ${bucket}`, 'no raw order-book push was captured in this window')
      : l2.crossed === 0
        ? check(PASS, `L2 book uncrossed in ${bucket}`, `${l2.n} raw book push(es), 0 crossed`)
        : check(PARTIAL, `L2 book uncrossed in ${bucket}`, `${l2.crossed}/${l2.n} raw book pushes reported crossed`)
  );

  // 4. The store->chart half of the chain.
  const chart = [...syms.values()].reduce(
    (a, s) => a + s.anyChartInput + s.anyChartUpdate + s.anyChartAppend + s.anyUiSummary,
    0
  );
  checks.push(
    chart > 0
      ? check(PASS, `chart consumed the series in ${bucket}`, `${chart} chart-boundary line(s)`)
      : check(
          PARTIAL,
          `chart consumed the series in ${bucket}`,
          'bars reached the store but NO boundary-8.chart_input / boundary-9.* line was emitted -- ' +
            'a symbol was not selected, so the paint half of the chain is unproven in this run'
        )
  );

  // 5. VWAP cannot be answered from the trace at all.
  checks.push(
    check(
      NOT_OBSERVABLE,
      `intraday VWAP over ${bucket}`,
      'no boundary line carries a per-bucket VWAP; requires a numeric readback of the rendered series'
    )
  );

  const status = checks.some((c) => c.status === PARTIAL)
    ? PARTIAL
    : checks.every((c) => c.status === PASS || c.status === NOT_OBSERVABLE)
      ? PASS
      : PENDING;
  return { key, label: SESSIONS[key].label, status, checks };
}

// --------------------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------------------
const args = process.argv.slice(2);
const logPath = args.find((a) => !a.startsWith('--'));
const asJson = args.includes('--json');
const symFilter = (() => {
  const i = args.indexOf('--symbols');
  return i >= 0 && args[i + 1] ? args[i + 1].split(',').map((s) => s.trim().toUpperCase()) : null;
})();

if (!logPath) {
  console.error('usage: node tools/session-verify.mjs <trace.log> [--json] [--symbols AAPL,MSFT]');
  process.exit(2);
}

let text;
try {
  text = readFileSync(logPath, 'utf8');
} catch (e) {
  console.error(`cannot read ${logPath}: ${e.message}`);
  process.exit(2);
}

const { syms, globalCounters } = analyse(text);
const symbols = [...syms.entries()]
  .filter(([k]) => !symFilter || symFilter.includes(k))
  .sort(([a], [b]) => a.localeCompare(b));

const verdicts = Object.keys(SESSIONS).map((k) => sessionVerdict(k, syms));

// Cross-cutting gate: single-exchange prices must never be canonical.
const alpacaCanonical = globalCounters.alpacaCanonical;
const feedGate = {
  status: alpacaCanonical === 0 ? PASS : PARTIAL,
  name: 'no single-exchange feed in canonical supply',
  detail:
    alpacaCanonical === 0
      ? 'no series_write / live.trade line names Alpaca as the canonical source'
      : `${alpacaCanonical} canonical line(s) named Alpaca — an IEX-only feed reached the canonical chart path`,
};

const overall = verdicts.some((v) => v.status === PARTIAL)
  ? PARTIAL
  : verdicts.every((v) => v.status === PASS)
    ? PASS
    : PENDING;

// Items a trace structurally cannot answer. Never counted as satisfied, but excluded from
// the PASS arithmetic so they cannot deadlock it — and always printed alongside a PASS.
const outstanding = verdicts.flatMap((v) =>
  v.checks.filter((c) => c.status === NOT_OBSERVABLE).map((c) => ({ session: v.label, name: c.name, detail: c.detail }))
);

const report = {
  log: logPath,
  symbols: symbols.map(([k, s]) => ({
    symbol: k,
    peakBars: s.peakBars,
    completeBars: s.completeBars,
    daysObserved: {
      PRE: [...s.days.PRE],
      RTH: [...s.days.RTH],
      ATH: [...s.days.ATH],
    },
    tradesBySession: s.tradesBySession,
    l2BySession: Object.fromEntries(
      Object.entries(s.l2BySession).map(([k, v]) => [k, { pushes: v.n, crossed: v.crossed }])
    ),
    canonicalSources: [...s.canonicalSources],
    chartBoundaryLines:
      s.anyChartInput + s.anyChartUpdate + s.anyChartAppend + s.anyUiSummary,
  })),
  feedGate,
  sessions: verdicts,
  outstandingNotObservable: outstanding,
  health: {
    decodeFailedLines: globalCounters.decodeFailed,
    feedRejectedRows: globalCounters.feedRejected,
    staleRecoveryEvents: globalCounters.staleRecovery,
    moomooResubLines: globalCounters.resub,
    moomooResubPartial: globalCounters.partialResub ?? 0,
    moomooStateTally: globalCounters.moomooState,
    triedProviders: [...globalCounters.triedProviders],
    intradayCoverageLines: globalCounters.intradayCoverageLines,
  },
  overall,
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const W = 78;
  console.log('='.repeat(W));
  console.log(`PAPER PARTY — SESSION VERIFICATION   ${logPath}`);
  console.log('='.repeat(W));
  console.log(`OVERALL: ${overall}`);
  console.log('');
  console.log('FEED GATE (applies to every session)');
  console.log(`  [${feedGate.status}] ${feedGate.name}`);
  console.log(`         ${feedGate.detail}`);
  console.log('');
  for (const v of verdicts) {
    console.log(`${v.label}  ->  ${v.status}`);
    for (const c of v.checks) {
      console.log(`  [${c.status.padEnd(24)}] ${c.name}`);
      console.log(`         ${c.detail}`);
    }
    console.log('');
  }
  console.log('PER-SYMBOL EVIDENCE');
  for (const s of report.symbols) {
    console.log(
      `  ${s.symbol.padEnd(6)} peakBars(PRE/RTH/ATH)=${s.peakBars.PRE}/${s.peakBars.RTH}/${s.peakBars.ATH}` +
        `  complete=${s.completeBars.PRE}/${s.completeBars.RTH}/${s.completeBars.ATH}` +
        `  prints=${s.tradesBySession.PRE}/${s.tradesBySession.RTH}/${s.tradesBySession.ATH}` +
        `  l2=${s.l2BySession.PRE.pushes}/${s.l2BySession.RTH.pushes}/${s.l2BySession.ATH.pushes}` +
        `  chartLines=${s.chartBoundaryLines}`
    );
    console.log(`         sources=[${s.canonicalSources.join(', ')}]`);
  }
  console.log('');
  console.log('HEALTH COUNTERS');
  for (const [k, v] of Object.entries(report.health)) {
    console.log(`  ${k.padEnd(24)} ${Array.isArray(v) ? v.join(', ') : JSON.stringify(v)}`);
  }
  console.log('');
  if (outstanding.length > 0) {
    console.log('NOT PROVEN FROM TRACE — still needs a live numeric readback');
    for (const o of outstanding) {
      console.log(`  [${o.session}] ${o.name}`);
      console.log(`         ${o.detail}`);
    }
    console.log('');
  }
  console.log('='.repeat(W));
  console.log(
    'A window with no observed traffic is PENDING, never PASS. Re-run this tool against a' +
      '\ntrace captured while that session is open to close it out.'
  );
}
