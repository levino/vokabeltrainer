import { berlinDate, dayName, daysBetween, EXAM_FOCUS_DAYS } from './exam';
import { languageName } from './langs';

/**
 * "Heute zu tun": the kid's fixed daily lessons (Levin's decision, plan
 * sections B and G). Per language, every day the same:
 *  - ✏️ one written test ("schriftlicher Test"): up to 10 words the kid
 *    should know, all on one screen, written on paper, one photo, checked by
 *    the app (src/pages/k/[kid]/test). Needs at least TEST_MIN known words;
 *    with fewer the test is left out that day.
 *  - 🎤 one oral round: native → foreign, checked by speech recognition
 *    (only for languages the recogniser knows).
 *  - 🧩 one multiple-choice round, if there are new words or words still in
 *    the multiple-choice phase ("neue Wörter"): meet the word, then pick it
 *    from four.
 * Also when nothing is due: the rounds are filled with known words. Nothing
 * piles up: a missed day just shows today's items again (FSRS keeps track of
 * what is due). On the day of a test of a language its items are optional
 * (the test at school is the practice of that day).
 * Pure; db.ts collects the numbers.
 */

export type TodoStyle = 'written' | 'oral' | 'mc';
export const TODO_STYLES: readonly TodoStyle[] = ['written', 'oral', 'mc'];
/** ?modus= values of the learning page. */
export const STYLE_PARAM: Record<TodoStyle, string> = { oral: 'muendlich', written: 'schriftlich', mc: 'mc' };
export const STYLE_LABEL: Record<TodoStyle, string> = { oral: 'mündlich', written: 'schriftlicher Test', mc: 'neue Wörter' };
export const STYLE_ICON: Record<TodoStyle, string> = { oral: '🎤', written: '✏️', mc: '🧩' };

/** A written test needs at least this many known words (fewer: no test that day). */
export const TEST_MIN = 5;
/** A language needs this many words for multiple choice (1 answer + 3 distractors). */
export const MC_MIN_WORDS = 4;
/** Words in a written test. */
export const TEST_WORDS = 10;

export interface TodoLangInput {
  /** Foreign language code (en, fr, …). */
  lang: string;
  /** "Französisch" */
  name: string;
  /** Words the kid learns in this language (active lists). */
  words: number;
  /** Words past the multiple-choice phase ("known": asked freely). */
  known: number;
  /** Known words due now. */
  due: number;
  /** Words never asked or still in the multiple-choice phase (incl. new test words). */
  mcOpen: number;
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
  /** "Test am Freitag!" for languages with a test coming. */
  tag: string | null;
  /** A short nudge, or null. */
  hint: string | null;
  /** Not required (test day of the language). */
  optional: boolean;
  done: boolean;
  /** Path of the round (relative to /k/<kid>/). */
  path: string;
}

/** A language not practised for this many days gets the "heute wieder dran?" nudge. */
export const STALE_DAYS = 3;

export const examTag = (date: string, daysLeft: number) =>
  daysLeft <= 0 ? 'Test heute!' : daysLeft === 1 ? 'Test morgen!' : `Test am ${dayName(date, daysLeft)}!`;

export const hintOf = (l: TodoLangInput, style: TodoStyle, t: number): string | null => {
  if (l.lastPracticedAt == null) return style === 'mc' ? 'Noch nicht angefangen – leg los!' : null;
  const days = Math.max(0, daysBetween(berlinDate(l.lastPracticedAt), berlinDate(t)));
  if (days >= STALE_DAYS) return `Seit ${days} Tagen nicht geübt – heute wieder dran?`;
  if (style === 'mc') return 'Neue Wörter kennenlernen und aus vier Antworten wählen.';
  if (style === 'written') return `${Math.min(TEST_WORDS, l.known)} Wörter auf Papier schreiben, ein Foto – ich korrigiere.`;
  if (l.due > 0) return l.due === 1 ? '1 Wort wartet auf dich.' : `${l.due} Wörter warten auf dich.`;
  return 'Laut sagen – ich höre zu.';
};

/** Key of a finished round: "fr:oral". */
export const doneKey = (lang: string, style: string) => `${lang}:${style}`;

const TITLE: Record<TodoStyle, (name: string) => string> = {
  written: (n) => `${n}: schriftlicher Test`,
  oral: (n) => `${n} mündlich`,
  mc: (n) => `${n}: neue Wörter`,
};

export const todoPath = (lang: string, style: TodoStyle) =>
  style === 'written' ? `test?${new URLSearchParams({ lang })}` : `lernen?${new URLSearchParams({ lang, modus: STYLE_PARAM[style] })}`;

/** The day's to-dos (without done state). `oralLangs`: languages the speech recogniser knows. */
export const buildTodos = (o: {
  langs: TodoLangInput[];
  exams: TodoExamInput[];
  /** Language × style of the rounds finished today (doneKey). */
  done?: ReadonlySet<string>;
  t: number;
  oralLang?: (lang: string) => boolean;
}): TodoItem[] => {
  const upcoming = o.exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.date.localeCompare(b.date));
  // Languages with words, plus languages that only an upcoming exam brings in.
  const langs = o.langs.filter((l) => l.words > 0 || l.mcOpen > 0);
  for (const e of upcoming)
    for (const lang of e.langs)
      if (!langs.some((l) => l.lang === lang))
        langs.push({ lang, name: languageName(lang), words: 0, known: 0, due: 0, mcOpen: 0, lastPracticedAt: null, ...o.langs.find((x) => x.lang === lang) });
  const examOf = (lang: string) => upcoming.find((e) => e.langs.includes(lang)) ?? null;
  // Languages with a test soon first, otherwise in the given order.
  const ordered = langs
    .map((l, i) => ({ l, i, exam: examOf(l.lang) }))
    .sort((a, b) => (a.exam ? a.exam.daysLeft : 1e9) - (b.exam ? b.exam.daysLeft : 1e9) || a.i - b.i);
  const items: TodoItem[] = [];
  for (const { l, exam } of ordered) {
    const styles: TodoStyle[] = [];
    if (l.known >= TEST_MIN) styles.push('written');
    if (l.known > 0 && (o.oralLang?.(l.lang) ?? true)) styles.push('oral');
    // MC needs the answer and three other words of the language as options.
    if (l.mcOpen > 0 && l.known + l.mcOpen >= MC_MIN_WORDS) styles.push('mc');
    const testDay = upcoming.some((e) => e.daysLeft === 0 && e.langs.includes(l.lang));
    for (const style of styles)
      items.push({
        key: doneKey(l.lang, style),
        lang: l.lang,
        style,
        title: TITLE[style](l.name),
        tag: exam && exam.daysLeft <= EXAM_FOCUS_DAYS ? examTag(exam.date, exam.daysLeft) : null,
        hint: testDay
          ? 'Heute ist der Test – diese Runde ist freiwillig.'
          : exam && exam.daysLeft <= EXAM_FOCUS_DAYS
            ? 'Die Testwörter kommen besonders oft dran.'
            : hintOf(l, style, o.t),
        optional: testDay,
        done: !!o.done?.has(doneKey(l.lang, style)),
        path: todoPath(l.lang, style),
      });
  }
  return sortTodos(items);
};

/** Stable: open before done (optional ones count as done). */
export const sortTodos = <T extends { done: boolean; optional: boolean }>(items: T[]) =>
  items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => Number(a.it.done || a.it.optional) - Number(b.it.done || b.it.optional) || a.i - b.i)
    .map((x) => x.it);

/** Is the day complete? Every required to-do done (and there was one). */
export const allTodosDone = (required: Iterable<string>, done: ReadonlySet<string>) => {
  const req = [...required];
  return req.length > 0 && req.every((k) => done.has(k));
};
