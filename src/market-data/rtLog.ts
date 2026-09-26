/**
 * Paper Party — Runtime Boundary Log (QA harness)
 *
 * Routes frontend runtime evidence into the captured backend stdout via the
 * `debug_log` Tauri command so a QA run can trace the full historical-bar pipeline
 * (selection sink -> dispatch -> provider -> normalization -> store -> chart input
 * -> render) end-to-end from one log file. No-op outside the Tauri shell; browser
 * runs just use console.
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../broker/tradezero/mappers';

export function rtLog(tag: string, message: string): void {
  const line = `[${tag}] ${message}`;
  console.log(`[PaperParty QA] ${line}`);
  if (isTauriRuntime()) {
    void invoke('debug_log', { msg: line }).catch(() => undefined);
  }
}