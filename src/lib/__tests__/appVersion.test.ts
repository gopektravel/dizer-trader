/**
 * TASK 1 â€” the displayed application version must be REAL.
 *
 * The Settings panel used to show a hardcoded literal ("0.1.8") regardless of
 * what was actually bundled/installed. These tests pin the replacement:
 * `getVersion()` inside Tauri, `__APP_VERSION__` (from package.json) outside.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildAppVersion, isTauri, resolveAppVersion } from '../appVersion';
// package.json is the single source of truth vite.config.ts injects, so a release bump can
// never leave this file asserting the previous version.
import pkg from '../../../package.json';

const g = globalThis as unknown as { window?: unknown };

afterEach(() => {
  delete g.window;
});

describe('appVersion', () => {
  it('is not inside Tauri in a plain node environment', () => {
    expect(isTauri()).toBe(false);
  });

  it('exposes the version Vite injected from package.json', () => {
    const v = buildAppVersion();
    expect(v).toMatch(/^\d+\.\d+\.\d+/);
    // The injected value is the real package version, never a placeholder.
    expect(v).not.toBe('0.0.0');
    expect(v).toBe(pkg.version);
  });

  it('resolves to the build version outside Tauri (no IPC, no throw)', async () => {
    await expect(resolveAppVersion()).resolves.toBe(pkg.version);
  });

  it('detects the Tauri bridge when present', () => {
    g.window = { __TAURI_INTERNALS__: {} };
    try {
      expect(isTauri()).toBe(true);
    } finally {
      delete g.window;
    }
  });
});
