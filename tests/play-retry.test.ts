import { describe, expect, it } from 'vitest';
import { type PlayAttempt, playWithRetry, reportGate, RETRY_DELAYS_MS } from '../src/lib/play-retry';

const run = (outcomes: PlayAttempt[], stopped?: () => boolean) => {
  const slept: number[] = [];
  let n = 0;
  return playWithRetry(async () => outcomes[n++] ?? 'failed', { sleep: async (ms) => void slept.push(ms), stopped }).then((r) => ({ ...r, slept, tries: n }));
};

describe('playing a clip with retries', () => {
  it('tries three times with 0.5 s and 1.5 s pauses, then gives up (→ „Kein Ton verfügbar“)', async () => {
    expect(RETRY_DELAYS_MS).toEqual([500, 1500]);
    expect(await run(['failed', 'failed', 'failed', 'played'])).toEqual({ outcome: 'failed', attempts: 3, slept: [500, 1500], tries: 3 });
  });
  it('stops at the first success', async () => {
    expect(await run(['played'])).toMatchObject({ outcome: 'played', attempts: 1, slept: [] });
    expect(await run(['failed', 'played'])).toMatchObject({ outcome: 'played', attempts: 2, slept: [500] });
  });
  it('does not retry an autoplay block or a stopped clip (no notice for those)', async () => {
    expect(await run(['blocked'])).toMatchObject({ outcome: 'blocked', attempts: 1 });
    expect(await run(['stopped'])).toMatchObject({ outcome: 'stopped', attempts: 1 });
  });
  it('a newer clip ends the retries', async () => {
    let stop = false;
    const r = await playWithRetry(
      async () => {
        stop = true;
        return 'failed';
      },
      { sleep: async () => {}, stopped: () => stop },
    );
    expect(r).toEqual({ outcome: 'stopped', attempts: 1 });
  });
  it('reports each text once per page, at most max', () => {
    const may = reportGate(2);
    expect([may('/api/audio/a/foreign'), may('/api/audio/a/foreign'), may('/api/audio/b/foreign'), may('/api/audio/c/foreign')]).toEqual([true, false, true, false]);
  });
});
