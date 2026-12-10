import { examCoverage, MAX_NEW_PER_ROUND } from './exam';
import { TODO_STYLES, type TodoStyle } from './plan';

/**
 * The day of a kid (Levin's decision, December 2026): nothing is planned
 * ahead. "Heute zu tun" is computed live from the kid's lists, tests and
 * settings whenever it is shown (plan.ts#buildTodos, db.ts#kidTodos); a round
 * is only made when the kid taps it (sessions, db.ts#startTaskRound). What
 * stays is the record of each day (table day_tasks, one row per to-do):
 *  - required: the to-dos the day asked for. Written when the to-dos are
 *    computed: new ones are added during the day, open ones that are gone
 *    (list deleted, paused, unassigned) are dropped – done ones stay.
 *  - done: the to-dos finished that day (a round of that language and style).
 * The night run (03:00 in Germany, db.ts#closeDays) closes the previous day:
 * a kid who never opened the app gets the to-dos the day would have had; then
 * the record never changes again. Week view, streak and the parents' traffic
 * light read these records for past days and the live state for today.
 * Pure helpers; db.ts does the reading and writing.
 */

/** Per-kid settings of the to-dos (tables student_languages / student_task_types, MCP update_kid). */
export interface PlanSettings {
  /** Languages the kid learns; null = all languages of the active lists (and upcoming tests). */
  langs: string[] | null;
  /** Task types of "Heute zu tun". */
  styles: TodoStyle[];
}

/** Settings from the kid's rows (no rows = default: all languages, all task types). */
export const planSettings = (kid: { langs?: readonly string[] | null; styles?: readonly string[] | null }): PlanSettings => {
  const styles = (kid.styles ?? []).filter((s): s is TodoStyle => (TODO_STYLES as readonly string[]).includes(s));
  return { langs: kid.langs?.length ? [...kid.langs] : null, styles: styles.length ? styles : [...TODO_STYLES] };
};

/** A to-do key ("en:mc") as language and task type. */
export const splitKey = (key: string) => {
  const i = key.lastIndexOf(':');
  return { lang: key.slice(0, i), style: key.slice(i + 1) };
};

/** Today's required to-dos after a fresh computation: the stored ones that
 * are still there or already done, plus the new ones. */
export const updateRequired = (stored: readonly string[], live: readonly string[], done: ReadonlySet<string>): string[] => {
  const kept = stored.filter((k) => live.includes(k) || done.has(k));
  return [...kept, ...live.filter((k) => !kept.includes(k))];
};

/** The night run on a day the kid opened: open to-dos that are gone by the
 * end of the day are dropped, nothing is added any more. */
export const finalRequired = (stored: readonly string[], live: readonly string[], done: ReadonlySet<string>): string[] =>
  stored.filter((k) => live.includes(k) || done.has(k));

/** Test words to introduce today: the still-new ones spread over the days
 * until EXAM_INTRO_DONE_DAYS before the test, at most MAX_NEW_PER_ROUND. */
export const examIntroToday = (stillNew: number, daysLeft: number) => Math.min(MAX_NEW_PER_ROUND, examCoverage(stillNew, daysLeft).perDay);

export interface ExamIntroInput {
  id: string;
  name: string;
  date: string;
  daysLeft: number;
  /** Test words never practised yet (ids, in list order), per language. */
  unintroduced: { lang: string; id: string }[];
}

export interface ExamIntro {
  id: string;
  name: string;
  date: string;
  daysLeft: number;
  /** Test words to introduce now (multiple-choice round). */
  introduce: string[];
  /** Test words of this language not introduced yet. */
  stillNew: number;
  /** Can they be introduced in time at MAX_NEW_PER_ROUND a day? */
  fits: boolean;
}

/** The upcoming tests of a language with the test words a multiple-choice
 * round introduces now (soonest test first, MAX_NEW_PER_ROUND in all). */
export const examIntros = (lang: string, exams: readonly ExamIntroInput[]): ExamIntro[] => {
  let budget = MAX_NEW_PER_ROUND;
  return exams
    .filter((e) => e.daysLeft >= 0 && e.unintroduced.some((u) => u.lang === lang))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((e) => {
      const stillNew = e.unintroduced.filter((u) => u.lang === lang).map((u) => u.id);
      const n = Math.min(budget, examIntroToday(stillNew.length, e.daysLeft));
      budget -= n;
      return { id: e.id, name: e.name, date: e.date, daysLeft: e.daysLeft, introduce: stillNew.slice(0, n), stillNew: stillNew.length, fits: examCoverage(stillNew.length, e.daysLeft).fits };
    });
};
