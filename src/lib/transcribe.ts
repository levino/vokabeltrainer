import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { ReadAnswer, TestItem } from './db';
import { languageName } from './langs';

/** Reads the handwritten answers of a test sheet. Injectable so tests and
 * local development can run without the Claude API. */
export type Transcriber = (image: SheetImage, items: SheetItem[]) => Promise<ReadAnswer[]>;
export interface SheetImage {
  /** base64, no data: prefix */
  data: string;
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp';
}
/** Only the number and the language of the expected answer go to the model –
 * never the expected answer itself, so it cannot "read" the right solution. */
export interface SheetItem {
  n: number;
  lang: string;
}

/** Reading failed in a way the kid should hear about (photo unreadable,
 * service unavailable). `message` is kid-friendly German. */
/** Reading the sheet failed on our side (Claude down, unusable reply); the photo does not count. */
export const READ_FAILED = 'Das hat gerade nicht geklappt, bitte später noch mal.';

export class TranscribeError extends Error {
  constructor(
    message: string,
    readonly reason: 'unreadable' | 'refusal' | 'unavailable',
  ) {
    super(message);
  }
}

export const MODEL = 'claude-sonnet-5-5';

const Answers = z.object({
  answers: z.array(
    z.object({
      number: z.number().int().describe('Nummer der Antwort auf dem Blatt (1, 2, …)'),
      text: z.string().describe('Genau das, was geschrieben steht; leer, wenn nichts dasteht'),
      legible: z.boolean().describe('false, wenn die Antwort nicht sicher lesbar ist'),
      real_word: z
        .boolean()
        .describe('true, wenn der Text genau so geschrieben ein richtig geschriebenes echtes Wort bzw. ein echter Ausdruck der erwarteten Sprache ist'),
    }),
  ),
});

const SYSTEM = `You transcribe handwritten answers from a photo of a child's vocabulary test sheet.
The child wrote numbered answers ("1. …", "2. …") on paper, possibly over several lines or columns.
Rules:
- Transcribe exactly what is written, letter by letter: keep spelling mistakes, missing or wrong accents, wrong articles and capitalisation as written. Never correct anything and never guess what the child meant.
- You are told the language each answer should be in; use it only to decide between letters that are hard to tell apart, not to fix words.
- Ignore crossed-out or scribbled-out text; if the child wrote a replacement, transcribe the replacement.
- If a number has no answer or is missing from the sheet, return an empty text with legible=true.
- If you cannot read an answer reliably, return your best reading of the letters (or an empty text) with legible=false.
- If the image is not a handwritten sheet at all, return an empty text with legible=false for every number.
- real_word: true if the text exactly as written is a correctly spelled, existing word or phrase of the expected language (e.g. "mouse" in English), false if it is misspelled or not a word ("hous"). This is only about spelling, not about whether it is the right answer.
- Return exactly one entry per number from 1 to N, in order.`;

/** The real transcriber: Claude Sonnet 5.5 (reading handwriting from a
 * photo needs it) with structured outputs. No fallback to another model: if
 * the call fails, the kid gets an error and tries again later. */
export const claudeTranscriber =
  (apiKey: string, opts: { model?: string; client?: Anthropic } = {}): Transcriber =>
  async (image, items) => {
    const client = opts.client ?? new Anthropic({ apiKey, maxRetries: 1, timeout: 60_000 });
    const format = betaZodOutputFormat(Answers);
    const list = items.map((it) => `${it.n}: ${languageName(it.lang)} (${it.lang})`).join('\n');
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await client.beta.messages.create({
        model: opts.model ?? MODEL,
        max_tokens: 4000,
        system: SYSTEM,
        output_config: { effort: 'low', format },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
              {
                type: 'text',
                text: `The sheet has ${items.length} answers (N = ${items.length}). Expected language of each answer:\n${list}`,
              },
            ],
          },
        ],
      });
    } catch (e) {
      if (e instanceof Anthropic.APIError) {
        console.error('transcribe: API error', e.status, e.message);
        if (e.status === 400)
          throw new TranscribeError('Mit diesem Foto komme ich nicht klar. Mach bitte noch eins.', 'unreadable');
        throw new TranscribeError(READ_FAILED, 'unavailable');
      }
      throw e;
    }
    if (res.stop_reason === 'refusal') {
      console.error('transcribe: refusal', res.stop_details);
      throw new TranscribeError('Dieses Foto kann ich leider nicht lesen. Mach bitte ein neues.', 'refusal');
    }
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    let parsed: z.infer<typeof Answers>;
    try {
      if (res.stop_reason === 'max_tokens') throw new Error('max_tokens');
      parsed = format.parse(text);
    } catch (e) {
      console.error('transcribe: unparseable answer', res.stop_reason, e);
      throw new TranscribeError(READ_FAILED, 'unavailable');
    }
    console.log('transcribe: ok', res.model, `in ${res.usage.input_tokens} / out ${res.usage.output_tokens} tokens`);
    const answers: ReadAnswer[] = items.map((it) => {
      const a = parsed.answers.find((x) => x.number === it.n);
      return a ? { number: it.n, text: a.text, legible: a.legible, realWord: a.real_word } : { number: it.n, text: '', legible: true };
    });
    if (answers.every((a) => !a.legible || !a.text.trim()))
      throw new TranscribeError('Ich kann auf dem Foto keine Antworten erkennen. Ist der Zettel gut zu sehen?', 'unreadable');
    return answers;
  };

/** Local development and e2e: "reads" the expected answers, with a typo in
 * the first one so the "small slip: right, spelling shown" path is visible.
 * Never used in production (see transcriberFor in config.ts). */
export const stubTranscriber =
  (test: { items: TestItem[] }): Transcriber =>
  async (_image, items) =>
    items.map((it) => {
      const expected = test.items.find((x) => x.n === it.n)?.expected ?? '';
      return { number: it.n, text: it.n === 1 ? typo(expected) : expected, legible: true };
    });

/** "der Hund" → "der Hunt": swaps the last letter (one slip: still right). */
const typo = (s: string) => (s.length > 3 ? s.slice(0, -1) + (s.at(-1) === 't' ? 'd' : 't') : s);
