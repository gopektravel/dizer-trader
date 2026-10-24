/**
 * rtLog sink contract.
 *
 * The boundary log has two halves with different costs:
 *   - a `console.log` trail that the integrity audit and the log-asserting suites read;
 *   - a TAURI forwarding half: an IPC round-trip into an unbuffered Rust `eprintln!`
 *     (global stderr lock) — real backpressure, and pure overhead for a normal session.
 *
 * The contract pinned here: the console trail is always emitted; the Tauri half is GATED on
 * the Advanced Diagnostics toggle; render-path tags are coalesced with every dropped line
 * accounted for; low-frequency evidence tags are never throttled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock('../../broker/tradezero/mappers', () => ({ isTauriRuntime: () => true }));

import { invoke } from '@tauri-apps/api/core';
import { rtLog, resetRtLogForTest } from '../rtLog';
import { resetLiveDiagnostics, setLiveDiagnosticsEnabled } from '../liveDiagnostics';

afterEach(() => {
  resetRtLogForTest();
  resetLiveDiagnostics();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('rtLog sink', () => {
  it('always emits the console trail', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    rtLog('boundary-7.seed', 'symbol=AAPL');
    expect(log).toHaveBeenCalledWith('[PaperParty QA] [boundary-7.seed] symbol=AAPL');
  });

  it('does NOT forward to the Tauri backend while diagnostics are OFF', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    rtLog('boundary-9.render', 'frame=1');
    rtLog('boundary-7.seed', 'symbol=AAPL');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('forwards to the backend once diagnostics are ON', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    setLiveDiagnosticsEnabled(true);
    rtLog('boundary-7.seed', 'symbol=AAPL');
    expect(invoke).toHaveBeenCalledWith('debug_log', { msg: '[boundary-7.seed] symbol=AAPL' });
  });

  it('NEVER throttles low-frequency evidence tags', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (let i = 0; i < 50; i += 1) rtLog('boundary-7.seed', `n=${i}`);
    expect(log).toHaveBeenCalledTimes(50);
  });

  it('adds NO forwarding backlog: suppressed lines are dropped, not queued', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // Flood while OFF: not one IPC is issued, and nothing accumulates on the JS side.
    for (let i = 0; i < 500; i += 1) rtLog('boundary-9.render', `frame=${i}`);
    expect(invoke).not.toHaveBeenCalled();

    // Turning it ON forwards only NEW lines — the suppressed flood is never replayed.
    setLiveDiagnosticsEnabled(true);
    vi.mocked(invoke).mockClear();
    rtLog('boundary-7.seed', 'symbol=AAPL');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('debug_log', { msg: '[boundary-7.seed] symbol=AAPL' });
  });

  it('coalesces render-path tags past the budget and accounts for every dropped line', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Budget is 40 per window for `boundary-9.render`.
    for (let i = 0; i < 105; i += 1) rtLog('boundary-9.render', `frame=${i}`);
    expect(log).toHaveBeenCalledTimes(40);

    // The window flush emits ONE accounting line carrying the count + the last payload.
    log.mockClear();
    resetRtLogForTest();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('[rtLog-window] tag=boundary-9.render');
    expect(log.mock.calls[0][0]).toContain('emitted=40');
    expect(log.mock.calls[0][0]).toContain('coalesced=65');
    expect(log.mock.calls[0][0]).toContain('last=frame=104');
  });
});
