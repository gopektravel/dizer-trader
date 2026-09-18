/**
 * Paper Party — Persistence & State Manager
 * 
 * Abstract store interface for user terminal preferences, window layout state,
 * trade logs, and daily execution journals.
 * 
 * Designed for future SQLite / Windows filesystem backing via Tauri FS / Store plugin.
 */

export interface TerminalWorkspaceState {
  activeSymbol: string;
  chartTimeframePrimary: '1m' | '5m';
  chartTimeframeSecondary: '5m' | '10m';
  risk1RAmount: number;
  orderQuantityDefault: number;
  activeBottomTab: 'positions' | 'orders' | 'account' | 'logs';
}

export interface PersistenceStore {
  saveWorkspaceState(state: TerminalWorkspaceState): Promise<void>;
  getWorkspaceState(): Promise<TerminalWorkspaceState | null>;
  logEvent(category: string, message: string, data?: unknown): Promise<void>;
  getRecentLogs(limit?: number): Promise<Array<{ timestamp: string; category: string; message: string }>>;
}

export class LocalStoragePersistenceManager implements PersistenceStore {
  private static readonly WORKSPACE_KEY = 'paper_party_workspace_v1';

  private inMemoryLogs: Array<{ timestamp: string; category: string; message: string }> = [];

  public async saveWorkspaceState(state: TerminalWorkspaceState): Promise<void> {
    try {
      localStorage.setItem(LocalStoragePersistenceManager.WORKSPACE_KEY, JSON.stringify(state));
    } catch {
      // Local fallback in case of restricted sandbox
    }
  }

  public async getWorkspaceState(): Promise<TerminalWorkspaceState | null> {
    try {
      const data = localStorage.getItem(LocalStoragePersistenceManager.WORKSPACE_KEY);
      if (data) {
        return JSON.parse(data) as TerminalWorkspaceState;
      }
    } catch {
      // fallback
    }
    return null;
  }

  public async logEvent(category: string, message: string, _data?: unknown): Promise<void> {
    const entry = {
      timestamp: new Date().toISOString(),
      category,
      message,
    };
    this.inMemoryLogs.unshift(entry);
    if (this.inMemoryLogs.length > 200) {
      this.inMemoryLogs.pop();
    }
  }

  public async getRecentLogs(limit: number = 50): Promise<Array<{ timestamp: string; category: string; message: string }>> {
    return this.inMemoryLogs.slice(0, limit);
  }
}

export const persistenceManager = new LocalStoragePersistenceManager();
