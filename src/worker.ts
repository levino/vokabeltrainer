import astro from '@astrojs/cloudflare/entrypoints/server';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { backgroundSynthesizer, type SpeechVars } from './lib/config';
import { mcpHandler } from './lib/mcp/handler';
import { providerOptions } from './lib/mcp/provider';
import { consumeSpeech } from './lib/tts-queue';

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
  /** Consumer of vokabeltrainer-tts: pre-generates read-aloud clips into R2. */
  async queue(batch, env) {
    const stats = await consumeSpeech(batch.messages, {
      store: env.AUDIO,
      synth: backgroundSynthesizer(env as unknown as SpeechVars),
    });
    console.log('tts queue', batch.queue, JSON.stringify(stats));
  },
} satisfies ExportedHandler<Env>;
