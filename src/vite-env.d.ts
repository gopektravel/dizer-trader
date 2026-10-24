/// <reference types="vite/client" />

/**
 * Injected by Vite (`define`) from package.json at build time.
 *
 * This is the NON-Tauri fallback for the application version label; inside the
 * Tauri webview the authoritative value comes from `getVersion()` (see
 * `src/lib/appVersion.ts`).
 */
declare const __APP_VERSION__: string;
