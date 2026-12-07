/** Playing a read-aloud clip with retries (src/scripts/audio.ts). Without
 * DOM, so the policy is unit-tested (tests/play-retry.test.ts). */

/** One try of playing a clip:
 *  - played:  it ran to the end;
 *  - failed:  network, HTTP error (5xx) or the clip could not be decoded – worth another try;
 *  - blocked: the browser refused to play without a tap (autoplay) – not a failure of the clip;
 *  - stopped: another clip started or the card changed. */
export type PlayAttempt = 'played' | 'failed' | 'blocked' | 'stopped';

/** Pauses before the 2nd and 3rd try: three tries in about two seconds. */
export const RETRY_DELAYS_MS: readonly number[] = [500, 1500];

export interface PlayResult {
  outcome: PlayAttempt;
  attempts: number;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs `attempt` until it is not 'failed' or the retries are used up.
 * `stopped()` is checked after each pause (a newer clip wins). Only an
 * outcome 'failed' means "Kein Ton verfügbar". */
export const playWithRetry = async (
  attempt: (n: number) => Promise<PlayAttempt>,
  opts: { delays?: readonly number[]; sleep?: (ms: number) => Promise<void>; stopped?: () => boolean } = {},
): Promise<PlayResult> => {
  const delays = opts.delays ?? RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? wait;
  for (let n = 1; ; n++) {
    if (opts.stopped?.()) return { outcome: 'stopped', attempts: n - 1 };
    const r = await attempt(n);
    if (r !== 'failed' || n > delays.length) return { outcome: r, attempts: n };
    await sleep(delays[n - 1]);
  }
};

/** Client-side limit for failure reports: once per language + text, at most `max` per page. */
export const reportGate = (max = 20) => {
  const seen = new Set<string>();
  return (lang: string, text: string): boolean => {
    const k = `${lang}\n${text}`;
    if (seen.has(k) || seen.size >= max) return false;
    seen.add(k);
    return true;
  };
};
