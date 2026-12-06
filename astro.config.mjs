// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import pwa from './src/pwa/integration';

export default defineConfig({
  output: 'server',
  adapter: cloudflare(),
  // Service worker /sw.js (offline + app shell cache), see src/pwa/.
  integrations: [pwa()],
  session: false,
  // CSRF is checked in src/middleware.ts so the OAuth token endpoint stays
  // reachable for MCP clients' servers.
  security: { checkOrigin: false },
});
