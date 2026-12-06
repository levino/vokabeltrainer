import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { claudeCommenter, commentPrompt, type CommentInput, MODEL, stubCommenter } from '../src/lib/feedback';

/** A fake SDK client that records the request and returns `reply` (or throws it). */
const fakeClient = (reply: Record<string, unknown> | Error) => {
  const calls: Record<string, unknown>[] = [];
  const client = {
    beta: {
      messages: {
        create: async (p: Record<string, unknown>) => {
          calls.push(p);
          if (reply instanceof Error) throw reply;
          return reply;
        },
      },
    },
  };
  return { calls, client: client as never };
};

const WRONG: CommentInput = { expected: 'the house', lang: 'en', heard: 'the mouse', correct: false, pronunciation: null, weakWords: [] };
const WEAK: CommentInput = {
  expected: 'the thumb',
  lang: 'en',
  heard: 'the thumb',
  correct: true,
  pronunciation: { score: 61, accuracy: 58, fluency: 85, completeness: 100, words: [{ word: 'the', accuracy: 90, error: 'None' }, { word: 'thumb', accuracy: 38, error: 'Mispronunciation' }] },
  weakWords: ['thumb'],
};

describe('Claude comment after a spoken answer', () => {
  it('asks Sonnet 5.5 with low effort, no thinking, server fallback and a German system prompt', async () => {
    const { calls, client } = fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: ' Fast! Richtig ist „the house“. ' }] });
    expect(await claudeCommenter('k', { client })(WRONG)).toBe('Fast! Richtig ist „the house“.');
    const p = calls[0];
    expect(p).toMatchObject({
      model: MODEL,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'between_tools' },
      output_config: { effort: 'low' },
    });
    expect(MODEL).toBe('claude-sonnet-5-5');
    expect(p.max_tokens).toBeLessThanOrEqual(500);
    expect(p.system).toContain('Deutsch');
    const msg = (p.messages as { role: string; content: string }[])[0];
    expect(msg.role).toBe('user');
    expect(msg.content).toContain('Richtige Lösung: the house');
    expect(msg.content).toContain('<gehört>the mouse</gehört>');
    expect(msg.content).toContain('Antwort gilt als: falsch');
  });

  it('passes the scores and the weak words', () => {
    const prompt = commentPrompt(WEAK);
    expect(prompt).toContain('Aussprache gesamt: 61/100');
    expect(prompt).toContain('thumb 38 (Mispronunciation)');
    expect(prompt).toContain('Schwache Wörter: thumb');
    expect(prompt).toContain('Sprache der Lösung: Englisch');
  });

  it('returns null on refusal, empty answers and API errors (the result still shows)', async () => {
    expect(await claudeCommenter('k', { client: fakeClient({ stop_reason: 'refusal', stop_details: null, content: [] }).client })(WRONG)).toBeNull();
    expect(await claudeCommenter('k', { client: fakeClient({ stop_reason: 'end_turn', content: [] }).client })(WRONG)).toBeNull();
    const err = new Anthropic.APIError(529, { type: 'error' }, 'overloaded', new Headers());
    expect(await claudeCommenter('k', { client: fakeClient(err).client })(WRONG)).toBeNull();
  });

  it('shortens an overlong comment', async () => {
    const long = 'Sehr gut gemacht! '.repeat(40);
    const out = await claudeCommenter('k', { client: fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: long }] }).client })(WEAK);
    expect(out!.length).toBeLessThanOrEqual(280);
    expect(out!.endsWith('…')).toBe(true);
  });

  it('has a stub for development', async () => {
    expect(await stubCommenter(WEAK)).toContain('thumb');
    expect(await stubCommenter(WRONG)).toContain('the house');
  });
});
