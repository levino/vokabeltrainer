import { berlinDate, daysBetween, dayName, examRoundKind, examWordsPerRound } from './exam';
import { languageName } from './langs';

/**
 * "Heute zu tun": the kid's daily lessons as a to-do list on the home page.
 * Every day each language the kid learns is practised in both styles – one
 * round spoken ("mündlich") and one round written ("schriftlich"): a kid with
 * English and French lists sees four items. Several lists of one language
 * count once (a round takes words from all of them). If an upcoming exam
 * covers the language, its rounds mix the test words with the normal
 * vocabulary (Testmischung, exam.ts#examWordsPerRound) and are marked ("Test
 * am Freitag!"). The day before the test the written round is a practice
 * test on paper with all test words; on the test day both to-dos count as
 * done and the round is an optional warm-up. An item is checked off
 * once a round in that language and style was finished today. Nothing piles
 * up: a missed day just shows today's four items again (FSRS keeps track of
 * what is due; a round is capped at the session size).
 * Pure; db.ts collects the numbers (kidTodos).
 */

export type TodoStyle = 'oral' | 'written';
export const TODO_STYLES: readonly TodoStyle[] = ['oral', 'written'];
/** ?modus= values of the learning page. */
export const STYLE_PARAM: Record<TodoStyle, string> = { oral: 'muendlich', written: 'schriftlich' };
export const STYLE_LABEL: Record<TodoStyle, string> = { oral: 'mündlich', written: 'schriftlich' };
export const STYLE_ICON: Record<TodoStyle, string> = { oral: '🎤', written: '✏️' };

export interface TodoLangInput {
  /** Foreign language code (en, fr, …). */
  lang: string;
  /** "Französisch" */
  name: string;
  /** Cards (word × direction) the kid learns in this language (active lists). */
  cards: number;
  /** Cards due now / never asked. */
  due: number;
  fresh: number;
  /** Latest answer in this language (any mode), null = never. */
  lastPracticedAt: number | null;
}

export interface TodoExamInput {
  id: string;
  name: string;
  date: string;
  daysLeft: number;
  /** Languages of the exam's words. */
  langs: string[];
}

export interface TodoItem {
  /** "fr:oral" */
  key: string;
  lang: string;
  style: TodoStyle;
  /** "Französisch mündlich" */
  title: string;
  /** "Test am Freitag!" for exam-focused rounds. */
  tag: string | null;
  /** A short nudge ("Seit 5 Tagen nicht geübt – heute wieder dran?"), or null. */
  hint: string | null;
  /** Test rounds: "mix", "probe" (practice test on paper) or "warmup" (test day). */
  examKind?: 'mix' | 'probe' | 'warmup';
  done: boolean;
  /** Query parameters of the round (/k/<kid>/lernen?…). */
  params: { lang: string; modus: string; exam?: string; n: number };
}

/** A language not practised for this many days gets the "heute wieder dran?" nudge. */
export const STALE_DAYS = 3;

export const examTag = (date: string, daysLeft: number) =>
  daysLeft <= 0 ? 'Test heute!' : daysLeft === 1 ? 'Test morgen!' : `Test am ${dayName(date, daysLeft)}!`;

/** "5 Testwörter + 5 aus deinem Wortschatz" (mix) or the practice test / warm-up line. */
export const examHint = (kind: 'mix' | 'probe' | 'warmup', daysLeft: number, n: number) => {
  if (kind === 'warmup') return 'Heute ist der Test – zum Aufwärmen kannst du alle Testwörter einmal üben.';
  if (kind === 'probe') return 'Probetest auf Papier: alle Testwörter, wie morgen im Test.';
  const k = Math.min(n, examWordsPerRound(daysLeft, n));
  return `${k} Testwörter + ${n - k} aus deinem Wortschatz`;
};

export const hintOf = (l: TodoLangInput, t: number, size: number): string | null => {
  if (l.lastPracticedAt == null) return 'Noch nicht angefangen – leg los!';
  const days = Math.max(0, daysBetween(berlinDate(l.lastPracticedAt), berlinDate(t)));
  if (days >= STALE_DAYS) return `Seit ${days} Tagen nicht geübt – heute wieder dran?`;
  if (l.due > 0 && l.due <= size) return l.due === 1 ? '1 Wort wartet auf dich.' : `${l.due} Wörter warten auf dich.`;
  if (l.due > size) return 'Wörter zum Wiederholen warten – eine Runde reicht für heute.';
  if (l.fresh > 0) return 'Neue Wörter warten auf dich.';
  return 'Extra-Runde üben – so sitzen die Wörter noch fester.';
};

/** Key of a finished round in `done`: "fr:oral". */
export const doneKey = (lang: string, style: string) => `${lang}:${style}`;

export const buildTodos = (o: {
  langs: TodoLangInput[];
  exams: TodoExamInput[];
  /** Language × style of the rounds finished today (doneKey). */
  done: ReadonlySet<string>;
  sessionSize: number;
  t: number;
  /** Speech recognition is available; without it only written rounds are asked for. */
  oral?: boolean;
}): TodoItem[] => {
  const n = Math.max(1, o.sessionSize || 10);
  const styles = o.oral === false ? (['written'] as const) : TODO_STYLES;
  const upcoming = o.exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.date.localeCompare(b.date));
  // Languages with words, plus languages that only an upcoming exam brings in.
  const langs = o.langs.filter((l) => l.cards > 0);
  for (const e of upcoming)
    for (const lang of e.langs)
      if (!langs.some((l) => l.lang === lang)) langs.push({ lang, name: languageName(lang), cards: 0, due: 0, fresh: 0, lastPracticedAt: null, ...o.langs.find((x) => x.lang === lang) });
  const examOf = (lang: string) => upcoming.find((e) => e.langs.includes(lang)) ?? null;
  // Languages with an exam first (soonest first), otherwise in the given order.
  const ordered = langs
    .map((l, i) => ({ l, i, exam: examOf(l.lang) }))
    .sort((a, b) => (a.exam ? a.exam.daysLeft : 1e9) - (b.exam ? b.exam.daysLeft : 1e9) || a.i - b.i);
  const items: TodoItem[] = [];
  for (const { l, exam } of ordered)
    for (const style of styles) {
      const kind = exam ? examRoundKind(exam.daysLeft, style) : undefined;
      items.push({
        key: doneKey(l.lang, style),
        lang: l.lang,
        style,
        title: kind === 'probe' ? `${l.name}: Probetest auf Papier` : kind === 'warmup' ? `${l.name} ${STYLE_LABEL[style]}: Aufwärmen` : `${l.name} ${STYLE_LABEL[style]}`,
        tag: exam ? examTag(exam.date, exam.daysLeft) : null,
        hint: exam && kind ? examHint(kind, exam.daysLeft, n) : hintOf(l, o.t, n),
        // Test day: nothing is required any more, the warm-up is optional.
        done: o.done.has(doneKey(l.lang, style)) || kind === 'warmup',
        examKind: kind,
        params: exam ? { lang: l.lang, modus: STYLE_PARAM[style], exam: exam.id, n } : { lang: l.lang, modus: STYLE_PARAM[style], n },
      });
    }
  // Stable: open before done.
  return items.map((it, i) => ({ it, i })).sort((a, b) => Number(a.it.done) - Number(b.it.done) || a.i - b.i).map((x) => x.it);
};

/** Is the day complete? Every to-do of the day done (and there was one). */
export const allTodosDone = (required: Iterable<string>, done: ReadonlySet<string>) => {
  const req = [...required];
  return req.length > 0 && req.every((k) => done.has(k));
};
