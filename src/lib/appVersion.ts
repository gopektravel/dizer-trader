/**
 * The REAL application version — single source of truth for the version label.
 *
 * Background: the Settings panel used to render a hardcoded literal
 * (`version="0.1.8"` in `DizerWorkspace.tsx`), so a correctly bundled 0.1.15
 * could still *display* 0.1.8. That literal is gone; the panel now receives the
 * value resolved here.
 *
 * Resolution order:
 *   1. Inside a Tauri webview — `getVersion()`, i.e. the bundler version
 *      (Cargo.toml / tauri.conf.json). This is what the user actually installed.
 *   2. Everywhere else (browser, jsdom, SSR/test) — `__APP_VERSION__`, injected
 *      by Vite from package.json at build time.
 */
import { useEffect, useState } from 'react';

/** True only inside a Tauri v2 webview (the internal bridge is present). */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** The build-time version injected by Vite from package.json. */
export function buildAppVersion(): string {
  return typeof __APP_VERSION__ === 'string' && __APP_VERSION__.length > 0 ? __APP_VERSION__ : '0.0.0';
}

let cached: string | null = null;

/** Resolve the running version: the Tauri bundler version, else the build version. */
export async function resolveAppVersion(): Promise<string> {
  if (cached !== null) return cached;
  if (isTauri()) {
    try {
      const { getVersion } = await import('@tauri-apps/api/app');
      const v = await getVersion();
      if (typeof v === 'string' && v.length > 0) {
        cached = v;
        return cached;
      }
    } catch {
      /* fall through to the build-time value */
    }
  }
  cached = buildAppVersion();
  return cached;
}

/** React binding for the version label (starts at the build version, upgrades in-app). */
export function useAppVersion(): string {
  const [version, setVersion] = useState<string>(buildAppVersion);
  useEffect(() => {
    let alive = true;
    resolveAppVersion()
      .then((v) => {
        if (alive) setVersion(v);
      })
      .catch(() => {
        /* the build-time value stands */
      });
    return () => {
      alive = false;
    };
  }, []);
  return version;
}
