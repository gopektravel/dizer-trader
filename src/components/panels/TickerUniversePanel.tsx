/**
 * Paper Party — Ticker Universe Watchlist Panel (M6)
 *
 * Functional, dense watchlist (replaces the M5 reserved strip):
 *  - Add/remove tickers. A new ticker starts MONITORED (background data maintained)
 *    but NEVER armed.
 *  - Click a symbol to SELECT it for the workspace. Selection is a pure visual
 *    retarget: it never starts/stops monitoring, and selection changes never
 *    unsubscribe other tickers.
 *  - Toggle MONITORED (keeps quotes/bars/T&S/depth alive for that symbol regardless
 *    of what is displayed) and ARMED (configuration for FUTURE evaluation only).
 *    ARMED has no execution path in M6 — there is no broker/order code reachable
 *    from this panel.
 *  - Per-ticker KEY LEVELS: add / edit price+label / enable / remove. User-entered
 *    prices are stored EXACTLY as validated — never silently shifted or clamped.
 *  - Invalid input (symbols, prices, labels) is rejected inline with a reason.
 *
 * Component is a thin bridge: ALL state lives in the NON-React `TickerUniverseStore`
 * (immutable snapshots + injected persistence). This component only subscribes,
 * renders, and forwards mutations.
 */

import React, { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { KeyLevel, TickerEntry, UniverseResult } from '../../universe/types';
import type { TickerUniverseStore } from '../../universe/TickerUniverseStore';

interface TickerUniversePanelProps {
  universe: TickerUniverseStore;
  selectedSymbol: string;
  onSelect: (symbol: string) => void;
}

export const TickerUniversePanel: React.FC<TickerUniversePanelProps> = ({
  universe,
  selectedSymbol,
  onSelect,
}) => {
  const [state, setState] = useState(() => universe.getSnapshot());
  const [addInput, setAddInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => universe.subscribe((next) => setState(next)), [universe]);

  const handleAdd = () => {
    const result = universe.addTicker(addInput);
    if (result.ok) {
      setAddInput('');
      setError(null);
    } else {
      setError(reasonText(result));
    }
  };

  const toggleExpand = (symbol: string) => {
    setExpanded((cur) => (cur === symbol ? null : symbol));
    setError(null);
  };

  return (
    <div className="univ-panel panel">
      <div className="panel-header">
        <div className="title">
          <span>TICKER UNIVERSE</span>
          <span style={{ color: 'var(--text-muted)', fontSize: '9px' }}>
            {state.tickers.length} TRACKED
          </span>
        </div>
      </div>

      <div className="univ-body">
        <div className="univ-add-row">
          <input
            className="univ-add-input"
            value={addInput}
            placeholder="SYMBOL"
            onChange={(e) => setAddInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleAdd();
            }}
            spellCheck={false}
          />
          <button className="univ-add-btn" onClick={handleAdd} title="ADD TICKER (starts MONITORED)">
            <Plus size={11} />
            ADD
          </button>
        </div>

        {error ? <div className="univ-error">{error}</div> : null}

        <div className="univ-list">
          {state.tickers.length === 0 ? (
            <div className="univ-empty">
              NO TICKERS — ADD ONE ABOVE TO START MONITORING
            </div>
          ) : (
            state.tickers.map((entry) => (
              <UniverseRow
                key={entry.symbol}
                entry={entry}
                selected={entry.symbol === selectedSymbol}
                expanded={expanded === entry.symbol}
                onSelect={() => onSelect(entry.symbol)}
                onToggleExpand={() => toggleExpand(entry.symbol)}
                onError={setError}
                universe={universe}
              />
            ))
          )}
        </div>

        <div className="univ-foot">
          MON = BACKGROUND DATA · ARMED = CONFIG ONLY — NO EXECUTION
        </div>
      </div>
    </div>
  );
};

const UniverseRow: React.FC<{
  entry: TickerEntry;
  selected: boolean;
  expanded: boolean;
  onSelect: () => void;
  onToggleExpand: () => void;
  onError: (error: string | null) => void;
  universe: TickerUniverseStore;
}> = ({ entry, selected, expanded, onSelect, onToggleExpand, onError, universe }) => {
  const setMonitored = (monitored: boolean) => {
    const result = universe.setMonitored(entry.symbol, monitored);
    if (!result.ok) onError(reasonText(result));
    else onError(null);
  };
  const setArmed = (armed: boolean) => {
    const result = universe.setArmed(entry.symbol, armed);
    if (!result.ok) onError(reasonText(result));
    else onError(null);
  };
  const remove = () => {
    const result = universe.removeTicker(entry.symbol);
    if (!result.ok) onError(reasonText(result));
    else onError(null);
  };

  return (
    <div className={`univ-row${selected ? ' univ-row-sel' : ''}`}>
      <div className="univ-row-top">
        <button className="univ-sym-btn font-mono" onClick={onSelect} title="SHOW THIS SYMBOL">
          {entry.symbol}
        </button>
        <label className="univ-cb" title="MONITORED — background data kept alive for this ticker">
          <input
            type="checkbox"
            checked={entry.monitored}
            onChange={(e) => setMonitored(e.target.checked)}
          />
          MON
        </label>
        <label
          className="univ-cb univ-cb-arm"
          title="ARMED — enabled for FUTURE evaluation. Configuration only: no execution in M6."
        >
          <input
            type="checkbox"
            checked={entry.armed}
            disabled={!entry.monitored}
            onChange={(e) => setArmed(e.target.checked)}
          />
          ARM
        </label>
        <button
          className={`univ-kl-toggle${expanded ? ' univ-kl-toggle-open' : ''}${entry.keyLevels.length > 0 ? ' univ-kl-toggle-has' : ''}`}
          onClick={onToggleExpand}
          title="KEY LEVELS"
        >
          {entry.keyLevels.length > 0 ? `LVL ${entry.keyLevels.length}` : 'LVL'}
        </button>
        <button className="univ-del-btn" onClick={remove} title="REMOVE TICKER">
          <Trash2 size={10} />
        </button>
      </div>
      {expanded ? <KeyLevelEditor row={entry} universe={universe} onError={onError} /> : null}
    </div>
  );
};

const KeyLevelEditor: React.FC<{
  row: TickerEntry;
  universe: TickerUniverseStore;
  onError: (error: string | null) => void;
}> = ({ row, universe, onError }) => {
  const [drafts, setDrafts] = useState<Record<string, KeyDraft>>({});
  const typedDraft = drafts[row.symbol] ?? { price: '', label: '' };
  const setTypedDraft = (patch: Partial<KeyDraft>) =>
    setDrafts((d) => ({ ...d, [row.symbol]: { ...typedDraft, ...patch } }));

  const commitLevel = (level: KeyLevel, field: 'price' | 'label', value: string) => {
    let patch: { price?: number; label?: string };
    if (field === 'price') {
      const price = parsePrice(value);
      if (price === null) return onError('PRICE MUST BE A POSITIVE NUMBER');
      patch = { price };
    } else {
      patch = { label: value };
    }
    const result = universe.updateKeyLevel(row.symbol, level.id, patch);
    if (result.ok) {
      setDrafts((d) => {
        const rest = { ...d };
        delete rest[row.symbol];
        return rest;
      });
      onError(null);
    } else {
      onError(reasonText(result));
    }
  };

  const commitAdd = () => {
    const price = parsePrice(typedDraft.price);
    if (price === null) return onError('PRICE MUST BE A POSITIVE NUMBER');
    const label = typedDraft.label.trim();
    const result = universe.addKeyLevel(row.symbol, price, label === '' ? undefined : label);
    if (result.ok) {
      setTypedDraft({ price: '', label: '' });
      onError(null);
    } else {
      onError(reasonText(result));
    }
  };

  const toggleLevel = (level: KeyLevel, enabled: boolean) => {
    const result = universe.setKeyLevelEnabled(row.symbol, level.id, enabled);
    if (!result.ok) onError(reasonText(result));
    else onError(null);
  };

  const removeLevel = (level: KeyLevel) => {
    const result = universe.removeKeyLevel(row.symbol, level.id);
    if (!result.ok) onError(reasonText(result));
    else onError(null);
  };

  return (
    <div className="univ-kl-editor">
      {row.keyLevels.map((level) => {
        const draft = drafts[`lv-${level.id}`] ?? { price: String(level.price), label: level.label ?? '' };
        const setDraft = (patch: Partial<KeyDraft>) =>
          setDrafts((d) => ({ ...d, [`lv-${level.id}`]: { ...draft, ...patch } }));
        return (
          <div className="univ-kl-row" key={level.id}>
            <input
              className="univ-kl-input univ-kl-price"
              value={draft.price}
              onChange={(e) => setDraft({ price: e.target.value })}
              onBlur={(e) => commitLevel(level, 'price', e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
              spellCheck={false}
              title="PRICE"
            />
            <input
              className="univ-kl-input univ-kl-label"
              value={draft.label}
              placeholder="note"
              onChange={(e) => setDraft({ label: e.target.value })}
              onBlur={(e) => commitLevel(level, 'label', e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
              spellCheck={false}
              title="LABEL (optional)"
            />
            <input
              type="checkbox"
              className="univ-kl-enabled"
              checked={level.enabled}
              title="ENABLED FOR FUTURE EVALUATION"
              onChange={(e) => toggleLevel(level, e.target.checked)}
            />
            <button className="univ-del-btn" onClick={() => removeLevel(level)} title="REMOVE LEVEL">
              <Trash2 size={9} />
            </button>
          </div>
        );
      })}

      <div className="univ-kl-add">
        <input
          className="univ-kl-input univ-kl-price"
          value={typedDraft.price}
          placeholder="1.2345"
          onChange={(e) => setTypedDraft({ price: e.target.value })}
          onKeyDown={(e) => e.key === 'Enter' && commitAdd()}
          spellCheck={false}
          title="NEW LEVEL PRICE"
        />
        <input
          className="univ-kl-input univ-kl-label"
          value={typedDraft.label}
          placeholder="note"
          onChange={(e) => setTypedDraft({ label: e.target.value })}
          onKeyDown={(e) => e.key === 'Enter' && commitAdd()}
          spellCheck={false}
          title="NEW LEVEL LABEL (optional)"
        />
        <button className="univ-add-btn univ-kl-add-btn" onClick={commitAdd}>
          <Plus size={10} />
          LVL
        </button>
      </div>
    </div>
  );
};

interface KeyDraft {
  price: string;
  label: string;
}

function parsePrice(raw: string): number | null {
  const price = Number.parseFloat(raw);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function reasonText(result: UniverseResult & { ok: false }): string;
function reasonText(result: UniverseResult): string | null;
function reasonText(result: UniverseResult): string | null {
  if (result.ok) return null;
  switch (result.reason) {
    case 'INVALID_SYMBOL':
      return 'INVALID SYMBOL (A-Z, 0-9, . or -; 1-10 chars)';
    case 'DUPLICATE_SYMBOL':
      return 'ALREADY IN UNIVERSE';
    case 'NOT_FOUND':
      return 'TICKER NOT FOUND';
    case 'INVALID_PRICE':
      return 'PRICE MUST BE A POSITIVE NUMBER';
    case 'INVALID_LABEL':
      return 'LABEL TOO LONG (MAX 48)';
    case 'INVALID_KEY_LEVEL':
      return 'KEY LEVEL NOT FOUND';
    case 'PERSISTENCE_FAILED':
      return 'COULD NOT SAVE — CHANGES RETAINED IN MEMORY';
  }
}