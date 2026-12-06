import { EXAM_INTRO_DONE_DAYS, NO_NEW_BEFORE_EXAM_DAYS } from './exam';
import { NEW_WORDS_PER_ROUND } from './packages';
import { buildTodos, type TodoExamInput, type TodoItem, type TodoLangInput, TODO_STYLES } from './plan';

/**
 * Der Tagesplan: what a kid's day holds, planned once a day (Workers Cron
 * Trigger at 03:00 UTC = 04:00/05:00 in Germany, src/worker.ts) and stored in
 * daily_plans; the app reads it and builds it lazily with the same function
 * if it is missing (new kid, cron failed) or stale (lists or tests changed
 * during the day). Pure; db.ts collects the inputs (ensureDailyPlan).
 *
 * Per language – every language is planned on its own, nothing in one
 * language changes another:
 *  - the to-dos of "Heute zu tun" (plan.ts#buildTodos, oral and written);
 *  - the new words of the normal vocabulary the to-dos will bring in
 *    (NEW_WORDS_PER_ROUND per to-do round; none in the last days before a
 *    test of that language) – a guide, rounds the kid asks for bring more;
 *  - for an upcoming test: the test words to introduce today. All test words
 *    must be introduced at least EXAM_INTRO_DONE_DAYS days before the test
 *    (never met for the first time the day before), so the ones still new
 *    are spread over the days until then – front-loaded, faster when many
 *    words come in late.
 */

export const PLAN_VERSION = 1;

export interface PlanExamInput extends TodoExamInput {
  /** Test words never practised yet, in list order (per language of the test). */
  unintroduced: { lang: string; vocabId: string }[];
}

export interface PlanLangInput extends TodoLangInput {
  /** New words of the normal vocabulary (no test words), in introduction order. */
  freshWords: string[];
}

export interface LangPlan {
  lang: string;
  /** New words of the normal vocabulary planned for today's to-dos. */
  newWords: string[];
  /** The upcoming test of this language, if any. */
  exam: { id: string; date: string; daysLeft: number; introduce: string[]; stillNew: number } | null;
}

export interface DayPlan {
  version: number;
  date: string;
  /** Changes when lists, languages or tests change: then the plan is rebuilt. */
  sig: string;
  /** The to-dos without their done state (that is read live from the rounds). */
  todos: Omit<TodoItem, 'done'>[];
  langs: LangPlan[];
}

/** Test words to introduce today: the still-new ones spread over the days
 * until EXAM_INTRO_DONE_DAYS before the test (all at once when that is reached). */
export const examIntroToday = (stillNew: number, daysLeft: number) =>
  stillNew <= 0 ? 0 : Math.ceil(stillNew / Math.max(1, daysLeft - EXAM_INTRO_DONE_DAYS));

/** What decides the plan (rebuilt when it changes during the day). */
export const planSig = (langs: PlanLangInput[], exams: PlanExamInput[]) =>
  JSON.stringify([
    langs.filter((l) => l.cards > 0).map((l) => l.lang).sort(),
    exams.map((e) => `${e.id}@${e.date}:${e.unintroduced.length > 0}`).sort(),
  ]);

export const buildDayPlan = (o: { date: string; t: number; sessionSize: number; langs: PlanLangInput[]; exams: PlanExamInput[] }): DayPlan => {
  const todos = buildTodos({ langs: o.langs, exams: o.exams, done: new Set(), sessionSize: o.sessionSize, t: o.t, oral: true }).map(
    ({ done: _done, ...rest }) => rest,
  );
  const upcoming = o.exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.date.localeCompare(b.date));
  const langCodes = [...new Set(todos.map((x) => x.lang))];
  const langs: LangPlan[] = langCodes.map((lang) => {
    const exam = upcoming.find((e) => e.langs.includes(lang)) ?? null;
    const input = o.langs.find((l) => l.lang === lang);
    const soon = upcoming.some((e) => e.langs.includes(lang) && e.daysLeft <= NO_NEW_BEFORE_EXAM_DAYS);
    const rounds = todos.filter((x) => x.lang === lang).length || TODO_STYLES.length;
    const stillNew = exam ? exam.unintroduced.filter((u) => u.lang === lang).map((u) => u.vocabId) : [];
    return {
      lang,
      newWords: soon ? [] : (input?.freshWords ?? []).slice(0, NEW_WORDS_PER_ROUND * rounds),
      exam: exam
        ? { id: exam.id, date: exam.date, daysLeft: exam.daysLeft, introduce: stillNew.slice(0, examIntroToday(stillNew.length, exam.daysLeft)), stillNew: stillNew.length }
        : null,
    };
  });
  return { version: PLAN_VERSION, date: o.date, sig: planSig(o.langs, o.exams), todos, langs };
};
