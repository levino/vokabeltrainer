// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  output: 'server',
  adapter: cloudflare(),
  session: false,
  // CSRF is checked in src/middleware.ts so the OAuth token endpoint stays
  // reachable for MCP clients' servers.
  security: { checkOrigin: false },
});
