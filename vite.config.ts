import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { manifestFor } from './src/pwa/manifest';

// Where the app is mounted is a deployment decision, not a source decision: Vercel serves
// it from the root (`/`) and GitHub Pages from the repository subpath (`/rupfit/`). The
// base comes from `APP_BASE_PATH` and defaults to the root, which is what a build with no
// configuration should produce; `pages.yml` sets the subpath explicitly. The service worker
// is registered with the `prompt` strategy: an update never replaces the running app under
// the owner's thumb (architecture §8).
//
export default defineConfig(({ mode }) => {
  /**
   * The cloud values (ADR-0002) arrive from the environment, and Vite does not read
   * `process.env` on its own: without this, a CI job that exports VITE_SUPABASE_URL built
   * a bundle with no project in it and the deployed app silently had no account.
   * `loadEnv` merges the `.env*` files with the prefixed process environment, and `define`
   * inlines the two values at build time, which is the only way a static app can receive
   * them. Absent values become empty strings, so an install without a project still builds.
   */
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  /**
   * `/` unless a deployment says otherwise. Not a `VITE_` variable on purpose: this is read
   * by the config at build time, not by the bundle at runtime, so it must not be inlined
   * into the client.
   */
  const base = process.env.APP_BASE_PATH ?? '/';
  /**
   * The commit this bundle is built from, so the phone can say which deploy it runs. CI
   * exports `GITHUB_SHA`; anything else stamps nothing and the card says so.
   */
  const build = (process.env.GITHUB_SHA ?? '').slice(0, 7);
  const cloud = {
    'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(env.VITE_SUPABASE_URL ?? ''),
    'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify(env.VITE_SUPABASE_ANON_KEY ?? ''),
  };

  return {
  base,
  define: { ...cloud, __BUILD__: JSON.stringify(build) },
  plugins: [
    react(),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}', 'art/*-editorial-v2.webp'],
        navigateFallback: `${base}index.html`,
        cleanupOutdatedCaches: true,
      },
      manifest: manifestFor(base),
    }),
  ],
  build: {
    target: 'es2023',
    sourcemap: true,
  },
  server: {
    // The visual-audit harness keeps Chromium profiles under tools/.tmp (gitignored).
    // Without this, every browser write is a file event and Vite reloads the page the
    // audit is standing on.
    watch: { ignored: ['**/tools/.tmp/**'] },
  },
  };
});
