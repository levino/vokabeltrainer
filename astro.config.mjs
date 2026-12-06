// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import { execSync } from 'node:child_process';
import pwa from './src/pwa/integration';

/** Build id shown in problem reports (src/scripts/report.ts): commit + build time. */
const buildId = (() => {
  let sha = process.env.WORKERS_CI_COMMIT_SHA?.slice(0, 7);
  if (!sha) {
    try {
      sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch {
      sha = 'unknown';
    }
  }
  return `${sha}-${new Date().toISOString().slice(0, 16)}`;
})();

export default defineConfig({
  output: 'server',
  adapter: cloudflare(),
  // Service worker /sw.js (offline + app shell cache), see src/pwa/.
  integrations: [pwa()],
  session: false,
  // The dev toolbar sits over the learning screen's bottom buttons (and e2e clicks).
  devToolbar: { enabled: false },
  // CSRF is checked in src/middleware.ts so the OAuth token endpoint stays
  // reachable for MCP clients' servers.
  security: { checkOrigin: false },
  vite: { define: { __APP_BUILD__: JSON.stringify(buildId) } },
});
