import React, { useState, useCallback, useEffect } from 'react';
import { ScenarioRunner } from '../../scenario/ScenarioLab';
import type { ScenarioResult } from '../../scenario/ScenarioLab';
import { getGenericScenario } from '../../scenario/labCatalog';

/**
 * Generic Scenario Lab panel — ISOLATED, SIMULATION ONLY.
 *
 * Drives the REAL paper engine through scripted steps. No chart replay — just
 * clean step-by-step controls and a compact results view.
 */
export const GenericScenarioLabPanel: React.FC<{
  scenarioId: string;
  onBack?: () => void;
}> = ({ scenarioId, onBack }) => {
  const scenario = getGenericScenario(scenarioId);
  const [runner, setRunner] = useState<ScenarioRunner>(() =>
    new ScenarioRunner(scenario, Date.now())
  );
  const [result, setResult] = useState<ScenarioResult | null>(null);

  // Reset when scenarioId changes (navigation)
  useEffect(() => {
    const r = new ScenarioRunner(scenario, Date.now());
    setRunner(r);
    setResult(null);
  }, [scenarioId]);

  const reset = useCallback(() => {
    const r = new ScenarioRunner(scenario, Date.now());
    setRunner(r);
    setResult(null);
  }, [scenario]);

  const step = useCallback(() => {
    if (!runner) return;
    const r = runner;
    r.step();
    setResult(r.result());
  }, [runner]);

  const runAll = useCallback(() => {
    if (!runner) return;
    const r = runner;
    r.runAll();
    setResult(r.result());
  }, [runner]);

  const replay = useCallback(() => {
    const r = new ScenarioRunner(scenario, Date.now());
    setRunner(r);
    r.replay();
    r.pause();
    r.runAll();
    setResult(r.result());
  }, [scenario]);

  const totalSteps = scenario.steps.length;
  const executed = result ? totalSteps : runner.currentStep;

  const statusColor = result
    ? result.pass
      ? 'var(--color-green, #00c853)'
      : 'var(--color-red, #ff3b30)'
    : 'var(--text-muted, #5e657d)';
  const statusLabel = result ? (result.pass ? 'PASS' : 'FAIL') : 'NOT RUN';

  return (
    <div
      data-testid="generic-scenario-lab"
      style={{
        padding: '10px 12px',
        fontFamily: 'var(--font-mono, monospace)',
        fontSize: 12,
        height: '100%',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        overflowY: 'auto',
        overflowX: 'hidden',
        background: 'var(--bg-base, #0b0d13)',
        color: 'var(--text-primary, #e6e8f0)',
      }}
    >
      {/* ── Header ───────────────────────────────────────────────────────── */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
          flex: '0 0 auto',
          marginBottom: 8,
        }}
      >
        <span data-testid="lab-status" style={{ marginLeft: 'auto', fontSize: 13, fontWeight: 800, letterSpacing: '0.08em', padding: '4px 12px', borderRadius: 3, color: statusColor, background: statusColor === 'var(--color-green, #00c853)' ? 'rgba(0,200,83,0.12)' : statusColor === 'var(--color-red, #ff3b30)' ? 'rgba(255,59,48,0.12)' : 'var(--bg-input, #0e1017)', border: `1px solid ${statusColor}` }}>
          {statusLabel}
        </span>
        {onBack && (
          <button
            onClick={onBack}
            style={{
              fontSize: 10,
              fontFamily: 'var(--font-mono, monospace)',
              padding: '3px 8px',
              cursor: 'pointer',
              background: 'var(--bg-input, #0e1017)',
              border: '1px solid var(--border-dim, #232838)',
              borderRadius: 3,
              color: 'var(--text-muted, #8b93a7)',
            }}
          >
            ← BACK
          </button>
        )}
        <span style={{ fontWeight: 800, letterSpacing: '0.08em', fontSize: 15, color: '#ffb300' }}>
          SCENARIO LAB · SIMULATION
        </span>
        <span style={{ fontSize: 10, letterSpacing: '0.06em', color: 'var(--text-muted, #5e657d)', border: '1px solid var(--border-dim, #1e2230)', borderRadius: 3, padding: '2px 6px' }}>
          SIM
        </span>
        <span
          style={{
            marginLeft: 'auto',
            fontSize: 13,
            fontWeight: 800,
            letterSpacing: '0.08em',
            padding: '4px 12px',
            borderRadius: 3,
            color: statusColor,
            background: statusColor === 'var(--color-green, #00c853)' ? 'rgba(0,200,83,0.12)' : statusColor === 'var(--color-red, #ff3b30)' ? 'rgba(255,59,48,0.12)' : 'var(--bg-input, #0e1017)',
            border: `1px solid ${statusColor}`,
          }}
        >
          {statusLabel}
        </span>
        <span data-testid="lab-addcount" style={{ fontSize: 12, color: 'var(--text-secondary, #9aa1b8)' }}>
          adds N/A
        </span>
        <span style={{ fontSize: 12, color: 'var(--text-secondary, #9aa1b8)' }}>
          STEP {executed}/{totalSteps}
        </span>
      </div>

      {/* ── Scenario summary ─────────────────────────────────────────────── */}
      <div
        style={{
          flex: '0 0 auto',
          marginBottom: 8,
          padding: '8px 10px',
          background: 'var(--bg-panel, #11131a)',
          border: '1px solid var(--border-dim, #1e2230)',
          borderRadius: 4,
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 800, letterSpacing: '0.04em', color: 'var(--text-primary, #e6e8f0)' }}>
          {scenario.name}
        </div>
        <div style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--text-secondary, #9aa1b8)', marginTop: 5 }}>
          {scenario.description}
        </div>
      </div>

      {/* ── Controls ─────────────────────────────────────────────────────── */}
      <div style={{ display: 'flex', gap: 6, marginBottom: 10, flexWrap: 'wrap' }}>
        <button data-testid="lab-step" onClick={step} disabled={runner.currentStep >= totalSteps} style={btnStyle(true, runner.currentStep >= totalSteps)}>
          STEP
        </button>
        <button data-testid="lab-runall" onClick={runAll} disabled={runner.currentStep >= totalSteps} style={btnStyle(false, runner.currentStep >= totalSteps)}>
          RUN ALL
        </button>
        <button data-testid="lab-reset" onClick={reset} style={btnStyle()}>
          RESET
        </button>
        <button data-testid="lab-replay" onClick={replay} style={btnStyle()}>
          REPLAY
        </button>
      </div>

      {/* ── Step progress chips (compact) ────────────────────────────────── */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
        {scenario.steps.map((s: { label: string }, i: number) => {
          const done = i < runner.currentStep;
          const active = i === runner.currentStep && !result;
          return (
            <span
              key={s.label}
              style={{
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: '0.05em',
                padding: '2px 8px',
                borderRadius: 10,
                color: done ? 'var(--color-green, #00c853)' : active ? '#ffb300' : 'var(--text-muted, #5e657d)',
                background: done ? 'var(--color-green-bg, rgba(0,200,83,0.12))' : active ? 'rgba(255,179,0,0.12)' : 'transparent',
                border: `1px solid ${done ? 'var(--color-green-border, rgba(0,200,83,0.35))' : active ? 'rgba(255,179,0,0.45)' : 'var(--border-dim, #1e2230)'}`,
              }}
            >
              {i + 1}. {s.label}
            </span>
          );
        })}
      </div>

      {/* ── Result details (collapsible) ─────────────────────────────────── */}
      {result && (
        <details data-testid="lab-checks" style={{ flex: '0 0 auto' }} open>
          <summary
            style={{
              cursor: 'pointer',
              fontSize: 12,
              fontWeight: 700,
              color: statusColor,
              padding: '6px 8px',
              background: 'rgba(0,0,0,0.15)',
              border: `1px solid ${statusColor}`,
              borderRadius: 3,
              marginBottom: 6,
              userSelect: 'none',
            }}
          >
            {statusLabel} — {scenario.name} — {result.checks.filter((c) => c.pass).length}/{result.checks.length} checks
          </summary>
          <div style={{ padding: '8px', fontSize: 11, lineHeight: 1.6 }}>
            <div style={{ marginBottom: 6 }}>
              <span style={{ color: 'var(--text-muted, #5e657d)' }}>Position: </span>
              <span style={{ fontWeight: 600 }}>{result.actualPosition}</span>
            </div>
            <div style={{ marginBottom: 6 }}>
              <span style={{ color: 'var(--text-muted, #5e657d)' }}>Events: </span>
              <span>{result.actualEventKinds.join(', ') || '(none)'}</span>
            </div>
            {result.actualRefusalCodes.length > 0 && (
              <div style={{ marginBottom: 6 }}>
                <span style={{ color: 'var(--text-muted, #5e657d)' }}>Refusals: </span>
                <span style={{ color: 'var(--color-red, #ff3b30)' }}>{result.actualRefusalCodes.join(', ')}</span>
              </div>
            )}
            <div style={{ marginBottom: 6, fontSize: 10, color: 'var(--text-muted, #5e657d)' }}>
              <strong>Checks:</strong>
            </div>
            {result.checks.map((c, i) => (
              <div key={i} style={{ marginBottom: 2, color: c.pass ? 'var(--color-green, #00c853)' : 'var(--color-red, #ff3b30)' }}>
                {c.pass ? '✓' : '✗'} {c.name} — {c.detail}
              </div>
            ))}
            <div style={{ marginTop: 8, fontSize: 10, color: 'var(--text-muted, #5e657d)' }}>
              <strong>Timeline:</strong>
            </div>
            {runner.stepResults.map((s) => (
              <div key={s.index} style={{ marginBottom: 4, paddingLeft: 8, borderLeft: '2px solid var(--border-mid, #2b3145)' }}>
                <div style={{ fontSize: 11, fontWeight: 700 }}>
                  {s.index + 1}. {s.label}
                </div>
                <div style={{ fontSize: 10, color: 'var(--text-secondary, #9aa1b8)' }}>
                  {s.events.map((e) => e.kind).join(' → ') || '(no events)'} · pos: {s.positionAfter ?? '?'}
                </div>
                {s.events
                  .filter((e) => e.reasonCode)
                  .map((e, i) => (
                    <div key={i} style={{ color: 'var(--color-red, #ff3b30)', fontSize: 9 }}>
                      ↳ {e.reasonCode}: {e.reason?.slice(0, 120)}
                    </div>
                  ))}
              </div>
            ))}
          </div>
        </details>
      )}

      {!result && (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted, #5e657d)', fontSize: 13 }}>
          Press <strong>STEP</strong> or <strong>RUN ALL</strong> to execute the scenario.
        </div>
      )}
    </div>
  );
};

const btnStyle = (primary = false, disabled = false): React.CSSProperties => ({
  fontSize: 10,
  fontFamily: 'var(--font-mono, monospace)',
  padding: '4px 10px',
  cursor: disabled ? 'not-allowed' : 'pointer',
  background: primary && !disabled ? 'rgba(255,179,0,0.15)' : 'var(--bg-input, #0e1017)',
  border: `1px solid ${primary && !disabled ? 'rgba(255,179,0,0.5)' : disabled ? 'var(--border-dim, #232838)' : 'var(--border-dim, #232838)'}`,
  borderRadius: 3,
  color: disabled ? 'var(--text-muted, #5e657d)' : primary ? '#ffb300' : 'var(--text-secondary, #9aa1b8)',
  opacity: disabled ? 0.5 : 1,
});