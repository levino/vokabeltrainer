import { env } from 'cloudflare:workers';
import { type ClassSyncConfig, classSyncConfigFrom, type ClassSyncVars } from './class-sync';
import { randomToken } from './crypto';
import type { TestItem } from './db';
import { claudeCommenter, type Commenter, stubCommenter } from './feedback';
import { type AudioStore, azureRecognizer, azureSynthesizer, type Recognizer, stubRecognizer, stubSynthesizer, type Synthesizer } from './speech';
import { adminEmailsFrom, type AdminVars } from './admin';
import { claudeSummarizer, recognizerTranscriber, type ReportAudioStore, type ReportDeps, stubSummarizer, stubVoiceTranscriber } from './reports';
import { claudeTranscriber, stubTranscriber, type Transcriber } from './transcribe';
import type { JobQueue } from './tts-queue';

/** Typed access to the Worker's bindings and settings. */
export const db = (): D1Database => env.DB;

let cachedSecret: Promise<string> | null = null;

/** Key that signs session cookies. Generated once and kept in D1, so the
 * deployment needs no manually set secret. SESSION_SECRET overrides it. */
export const sessionSecret = (): Promise<string> => {
  const override = (env as unknown as { SESSION_SECRET?: string }).SESSION_SECRET;
  if (override) return Promise.resolve(override);
  cachedSecret ??= (async () => {
    await db()
      .prepare('INSERT OR IGNORE INTO app_secrets (name, value, created_at) VALUES (?, ?, ?)')
      .bind('session', randomToken(32), Date.now())
      .run();
    const row = await db().prepare("SELECT value FROM app_secrets WHERE name = 'session'").first<{ value: string }>();
    return row!.value;
  })();
  cachedSecret.catch(() => (cachedSecret = null));
  return cachedSecret;
};

export const oidcConfig = (origin: string) => ({
  issuer: env.OIDC_ISSUER,
  clientId: env.OIDC_CLIENT_ID,
  // Only for a confidential client; the Zitadel app is a public PKCE client.
  clientSecret: (env as unknown as { OIDC_CLIENT_SECRET?: string }).OIDC_CLIENT_SECRET || undefined,
  redirectUri: `${origin}/auth/callback`,
});

/** Optional allow-list (var or secret ALLOWED_EMAILS); unset = everyone. */
export const allowedEmails = (): string[] =>
  ((env as unknown as { ALLOWED_EMAILS?: string }).ALLOWED_EMAILS ?? '')
    .split(',')
    .map((s: string) => s.trim().toLowerCase())
    .filter(Boolean);

type DevLoginVars = { DEV_LOGIN?: string; PREVIEW?: string };

const isLocalhost = (url: URL) => url.hostname === 'localhost' || url.hostname === '127.0.0.1';

/** Preview deployment (`wrangler preview`): PREVIEW=1 is set only in the
 * `previews` block of wrangler.jsonc, and previews live on *.workers.dev. */
export const isPreviewDeployment = (vars: DevLoginVars, url: URL): boolean =>
  vars.PREVIEW === '1' && url.hostname.endsWith('.workers.dev');

/** /auth/dev-login (log in as a fixed test parent without Zitadel) works
 * - locally: DEV_LOGIN=1 *and* localhost, or
 * - on preview deployments (own D1/KV with demo data): PREVIEW=1 *and* a
 *   *.workers.dev host.
 * Production has neither var and runs on a custom domain, so never there. */
export const devLoginAllowed = (vars: DevLoginVars, url: URL): boolean =>
  (vars.DEV_LOGIN === '1' && isLocalhost(url)) || isPreviewDeployment(vars, url);

export const devLoginEnabled = (url: URL): boolean => devLoginAllowed(env as unknown as DevLoginVars, url);

export const isPreview = (url: URL): boolean => isPreviewDeployment(env as unknown as DevLoginVars, url);

/** Who reads the photographed test sheet. TRANSCRIBE_STUB=1 (local .dev.vars
 * only) swaps Claude for a stub – like DEV_LOGIN it is ignored unless the
 * request goes to localhost, so it can never answer in production. */
export const transcriberFor = (url: URL, test: { items: TestItem[] }): Transcriber | null => {
  const e = env as unknown as { TRANSCRIBE_STUB?: string; ANTHROPIC_API_KEY?: string };
  if (e.TRANSCRIBE_STUB === '1' && isLocalhost(url)) return stubTranscriber(test);
  return e.ANTHROPIC_API_KEY ? claudeTranscriber(e.ANTHROPIC_API_KEY) : null;
};

export interface SpeechVars {
  SPEECH_STUB?: string;
  AZURE_SPEECH_KEY?: string;
  AZURE_SPEECH_REGION?: string;
  ANTHROPIC_API_KEY?: string;
}
export interface SpeechServices {
  /** Text to speech (null: not set up → „Kein Ton verfügbar“; the browser never reads with its own voice). */
  synth: Synthesizer | null;
  /** Speech recognition with pronunciation assessment (null: oral mode unavailable). */
  recognize: Recognizer | null;
  /** Claude's short comment after a spoken answer (null: no comment). */
  comment: Commenter | null;
}

/** Azure Speech and Claude for oral mode and read-aloud. SPEECH_STUB=1
 * (local .dev.vars only) swaps all three for stubs – like TRANSCRIBE_STUB
 * it is ignored unless the request goes to localhost. Previews have no
 * secrets, so there everything is null and the UI says "nicht eingerichtet". */
export const speechServices = (vars: SpeechVars, url: URL): SpeechServices => {
  if (vars.SPEECH_STUB === '1' && isLocalhost(url)) return { synth: stubSynthesizer, recognize: stubRecognizer, comment: stubCommenter };
  const region = vars.AZURE_SPEECH_REGION || 'germanywestcentral';
  const key = vars.AZURE_SPEECH_KEY;
  return {
    synth: key ? azureSynthesizer(key, region) : null,
    recognize: key ? azureRecognizer(key, region) : null,
    comment: vars.ANTHROPIC_API_KEY ? claudeCommenter(vars.ANTHROPIC_API_KEY) : null,
  };
};

export const speechFor = (url: URL): SpeechServices => speechServices(env as unknown as SpeechVars, url);

/** Synthesizer for the queue consumer, which has no request URL: Azure if
 * the key is set, else the stub when SPEECH_STUB=1 (its clips live under
 * their own cache keys, which only the localhost play route reads). */
export const backgroundSynthesizer = (vars: SpeechVars): Synthesizer | null =>
  vars.AZURE_SPEECH_KEY
    ? azureSynthesizer(vars.AZURE_SPEECH_KEY, vars.AZURE_SPEECH_REGION || 'germanywestcentral')
    : vars.SPEECH_STUB === '1'
      ? stubSynthesizer
      : null;

/** R2 bucket with the generated clips (AUDIO), if bound. */
export const audioStore = (): AudioStore | null => (env as unknown as { AUDIO?: AudioStore }).AUDIO ?? null;

/** Queue for pre-generating clips (TTS_QUEUE); not bound on previews. */
export const speechQueue = (): JobQueue | null => (env as unknown as { TTS_QUEUE?: JobQueue }).TTS_QUEUE ?? null;

/** "Problem melden" (src/lib/reports.ts): the voice note is transcribed by
 * the Azure recogniser (de-DE) and summarised by Claude. With SPEECH_STUB=1
 * or TRANSCRIBE_STUB=1 on localhost both are stubs; without keys they are
 * skipped and the report is stored all the same. */
export const reportServices = (vars: SpeechVars & { TRANSCRIBE_STUB?: string }, url: URL): Omit<ReportDeps, 'db' | 'store'> => {
  const stub = (vars.SPEECH_STUB === '1' || vars.TRANSCRIBE_STUB === '1') && isLocalhost(url);
  if (stub) return { transcribe: stubVoiceTranscriber, summarize: stubSummarizer };
  const { recognize } = speechServices(vars, url);
  return {
    transcribe: recognize ? recognizerTranscriber(recognize) : null,
    summarize: vars.ANTHROPIC_API_KEY ? claudeSummarizer(vars.ANTHROPIC_API_KEY) : null,
  };
};

export const reportDeps = (url: URL): ReportDeps => ({
  db: db(),
  store: (env as unknown as { AUDIO?: ReportAudioStore }).AUDIO ?? null,
  ...reportServices(env as unknown as SpeechVars, url),
});

/** App admins (src/lib/admin.ts): var ADMIN_EMAILS, falling back to REPORT_ADMIN_EMAILS. */
export const appAdminEmails = (vars: AdminVars = env as unknown as AdminVars): string[] => adminEmailsFrom(vars);
/** @deprecated same as appAdminEmails. */
export const reportAdminEmails = appAdminEmails;

/** Zitadel class sync (src/lib/class-sync.ts); null unless the secret
 * ZITADEL_SYNC_TOKEN is set. */
export const classSync = (): ClassSyncConfig | null => classSyncConfigFrom(env as unknown as ClassSyncVars);

/** Verbformen üben (experimentell, docs/plans/konjugation.md). On unless the
 * var CONJUGATION is "off"; kids only see it once a parent entered verb forms
 * (add_conjugation) for one of their active lists. */
export const conjugationEnabled = (): boolean => (env as unknown as { CONJUGATION?: string }).CONJUGATION !== 'off';
