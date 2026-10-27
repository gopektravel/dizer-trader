import React, { useState, useCallback, useMemo } from 'react';
import { AddLimitLabPanel } from './AddLimitLabPanel';
import { Hammer01LabPanel } from './Hammer01LabPanel';
import { Hammer02LabPanel } from './Hammer02LabPanel';
import { ReplayLabPanel } from './ReplayLabPanel';
import { GenericScenarioLabPanel } from './GenericScenarioLabPanel';
import { LAB_SCENARIOS } from '../../scenario/labCatalog';

/**
 * Unified Scenario Lab panel — single entry point for all scenarios.
 *
 * ISOLATED, SIMULATION ONLY. Never touches real paper store, providers or settings.
 */
export const ScenarioLabPanel: React.FC = () => {
  const [selectedId, setSelectedId] = useState<string>(LAB_SCENARIOS[0].id);

  const selected = useMemo(
    () => LAB_SCENARIOS.find((s) => s.id === selectedId)!,
    [selectedId]
  );

  const onScenarioChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    setSelectedId(e.target.value);
  }, []);

  return (
    <div
      data-testid="scenario-lab-unified"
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
        <span style={{ fontWeight: 800, letterSpacing: '0.08em', fontSize: 15, color: '#ffb300' }}>
          SCENARIO LAB · SIMULATION
        </span>
        <span style={{ fontSize: 10, letterSpacing: '0.06em', color: 'var(--text-muted, #5e657d)', border: '1px solid var(--border-dim, #1e2230)', borderRadius: 3, padding: '2px 6px' }}>
          SIM
        </span>
        <span style={{ fontSize: 10, color: 'var(--text-muted, #5e657d)' }}>isolated · deterministic · real engine · no live providers</span>
      </div>

      {/* ── Scenario selector ────────────────────────────────────────────── */}
      <div style={{ marginBottom: 8 }}>
        <label style={{ display: 'block', fontSize: 10, opacity: 0.6, marginBottom: 4 }}>SCENARIO</label>
        <select
          data-testid="lab-scenario-selector"
          value={selectedId}
          onChange={onScenarioChange}
          style={{
            width: '100%',
            fontSize: 12,
            fontFamily: 'var(--font-mono, monospace)',
            padding: '6px 10px',
            background: 'var(--bg-input, #0e1017)',
            border: '1px solid var(--border-dim, #232838)',
            borderRadius: 3,
            color: 'var(--text-primary, #e6e8f0)',
          }}
        >
          {LAB_SCENARIOS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>

      {/* ── Scenario description ─────────────────────────────────────────── */}
      <div style={{ flex: '0 0 auto', marginBottom: 8 }}>
        <div style={{ fontSize: 13, fontWeight: 800, letterSpacing: '0.04em', color: 'var(--text-primary, #e6e8f0)', marginBottom: 4 }}>
          {selected.name}
        </div>
        <div style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--text-secondary, #9aa1b8)' }}>
          {selected.summary}
        </div>
        {selected.replay === 'steps' && (
          <div style={{ fontSize: 10, color: 'var(--text-muted, #5e657d)', marginTop: 4 }}>
            ⚠ This scenario has step-by-step controls only (no chart replay).
          </div>
        )}
      </div>

      {/* ── Loaded scenario panel ────────────────────────────────────────── */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {selected.id === 'session-replay' ? (
          <ReplayLabPanel />
        ) : selected.id === 'hammer01' ? (
          <Hammer01LabPanel />
        ) : selected.id === 'hammer02' ? (
          <Hammer02LabPanel />
        ) : selected.kind === 'visual' ? (
          <AddLimitLabPanel />
        ) : (
          <GenericScenarioLabPanel scenarioId={selected.id} onBack={() => {}} />
        )}
      </div>
    </div>
  );
};