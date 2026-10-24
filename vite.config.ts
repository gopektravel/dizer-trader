import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;

// package.json is the build-time source of the version. It is injected as a
// compile-time constant (`__APP_VERSION__`) so the version label has a correct
// value even outside the Tauri webview. See `src/lib/appVersion.ts`.
const pkg = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "./package.json"), "utf8"),
) as { version: string };

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },

  /**
   * TEST RUNNER SEPARATION (Beta 0.1.29, audit finding D2).
   *
   * `npm test` used to be red out of the box for a reason unrelated to any test's correctness:
   * vitest's DEFAULT include glob — the recursive "any test or spec file" pattern — matched the
   * eight `interaction-test/*.test.mjs` files. Those are NOT vitest suites: they are standalone
   * scripts that spawn their own Vite dev server on port 1922 and drive a real Chromium through
   * Playwright, plus a couple of `node:test` scripts. Collected by vitest they fail
   * immediately, so a perfectly healthy source suite still reported a failure count.
   *
   * The fix scopes vitest to `src/` and excludes `interaction-test/` explicitly, in BOTH the
   * include and the exclude, so a file added to that folder later cannot slip back in. Nothing
   * was deleted or moved; every browser scenario is still present and is run by
   * `npm run test:interaction`, which executes each one as the standalone script it is.
   */
  test: {
    include: ["src/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    exclude: ["**/node_modules/**", "**/dist/**", "src-tauri/**", "interaction-test/**"],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
