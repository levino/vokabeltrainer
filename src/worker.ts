import astro from '@astrojs/cloudflare/entrypoints/server';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { mcpHandler } from './lib/mcp/handler';
import { providerOptions } from './lib/mcp/provider';

const providers = new Map<string, OAuthProvider>();

export default {
  fetch(request, env, ctx) {
    const origin = new URL(request.url).origin;
    let provider = providers.get(origin);
    if (!provider) {
      provider = new OAuthProvider(providerOptions(origin, { apiHandler: mcpHandler, defaultHandler: astro }));
      providers.set(origin, provider);
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
