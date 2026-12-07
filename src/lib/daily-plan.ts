import { EXAM_INTRO_DONE_DAYS, examCoverage, MAX_NEW_PER_ROUND, NO_NEW_BEFORE_EXAM_DAYS } from './exam';
import { NEW_WORDS_PER_ROUND } from './packages';
import { buildTodos, type TodoExamInput, type TodoItem, type TodoLangInput } from './plan';

/**
 * Der Tagesplan – a fixed record of a kid's day (Befund 8, plan section D).
 * Written once per kid and German calendar day: at night by the Workers Cron
 * Trigger (03:00 UTC, src/worker.ts), lazily by the app if the cron missed
 * the kid. Then it stays as it is:
 *  - the required to-dos (languages × rounds, plan.ts#buildTodos), with the
 *    test references and the words planned for the day, contents copied (a
 *    list deleted later does not change the history);
 *  - the rounds finished that day are recorded into it (daily_plans.done);
 *  - the day's status (all required to-dos done) is read from it – week
 *    points and the streak only read these fixed records, so assigning a new
 *    language never takes back a day that was "geschafft".
 * A list, language or test added during the day extends today's plan (hook
 * in db.ts#extendTodaysPlan): new to-dos are added. A list deleted, unassigned
 * or paused during the day trims today's plan (db.ts#pruneTodaysPlan): its
 * still-open required to-dos go, so the day can still be "geschafft". The
 * past stays untouched.
 * Pure; db.ts collects the inputs (ensureDailyPlan).
 */

export const PLAN_VERSION = 2;
/** Revision of the to-do rules (plan.ts#buildTodos). A stored plan of today
 * with an older revision is extended once by a fresh one (extendPlan: the
 * to-dos the new rules require are added, nothing is removed). 2: every
 * language with words always gets all three to-dos. */
export const PLAN_RULES = 2;

export interface PlanWord {
  id: string;
  foreign: string;
  native: string;
}

export interface PlanExamInput extends TodoExamInput {
  /** Test words never practised yet, in list order (per language of the test). */
  unintroduced: { lang: string; word: PlanWord }[];
}

export interface PlanLangInput extends TodoLangInput {
  /** New words of the normal vocabulary (no test words), in introduction order. */
  freshWords: PlanWord[];
}

export interface PlanExam {
  id: string;
  name: string;
  date: string;
  daysLeft: number;
  /** Test words to introduce today (multiple-choice round). */
  introduce: PlanWord[];
  /** Test words of this language not introduced yet. */
  stillNew: number;
  /** Can they be introduced in time at MAX_NEW_PER_ROUND a day? */
  fits: boolean;
}

export interface LangPlan {
  lang: string;
  /** New words of the normal vocabulary planned for today's multiple-choice round. */
  newWords: PlanWord[];
  /** Upcoming tests of this language (soonest first). */
  exams: PlanExam[];
}

export type PlanTodo = Omit<TodoItem, 'done'>;

export interface DayPlan {
  version: number;
  /** PLAN_RULES the plan was built (or last extended) with; missing = 1. */
  rules?: number;
  date: string;
  /** The to-dos without their done state (that is daily_plans.done). */
  todos: PlanTodo[];
  langs: LangPlan[];
}

/** Keys of the required to-dos of a plan. */
export const requiredKeys = (plan: Pick<DayPlan, 'todos'>) => plan.todos.filter((t) => !t.optional).map((t) => t.key);

/** Test words to introduce today: the still-new ones spread over the days
 * until EXAM_INTRO_DONE_DAYS before the test, at most MAX_NEW_PER_ROUND. */
export const examIntroToday = (stillNew: number, daysLeft: number) =>
  Math.min(MAX_NEW_PER_ROUND, examCoverage(stillNew, daysLeft).perDay);

export const buildDayPlan = (o: { date: string; t: number; langs: PlanLangInput[]; exams: PlanExamInput[]; oralLang?: (lang: string) => boolean }): DayPlan => {
  const todos = buildTodos({ langs: o.langs, exams: o.exams, t: o.t, oralLang: o.oralLang }).map(({ done: _done, ...rest }) => rest);
  const upcoming = o.exams.filter((e) => e.daysLeft >= 0).sort((a, b) => a.date.localeCompare(b.date));
  const langCodes = [...new Set(todos.map((x) => x.lang))];
  const langs: LangPlan[] = langCodes.map((lang) => {
    const input = o.langs.find((l) => l.lang === lang);
    const soon = upcoming.some((e) => e.langs.includes(lang) && e.daysLeft <= NO_NEW_BEFORE_EXAM_DAYS);
    let budget = MAX_NEW_PER_ROUND;
    const exams = upcoming
      .filter((e) => e.langs.includes(lang))
      .map((e): PlanExam => {
        const stillNew = e.unintroduced.filter((u) => u.lang === lang).map((u) => u.word);
        const n = Math.min(budget, examIntroToday(stillNew.length, e.daysLeft));
        budget -= n;
        return { id: e.id, name: e.name, date: e.date, daysLeft: e.daysLeft, introduce: stillNew.slice(0, n), stillNew: stillNew.length, fits: examCoverage(stillNew.length, e.daysLeft).fits };
      });
    return { lang, newWords: soon ? [] : (input?.freshWords ?? []).slice(0, Math.min(budget, NEW_WORDS_PER_ROUND)), exams };
  });
  return { version: PLAN_VERSION, rules: PLAN_RULES, date: o.date, todos, langs };
};

/** Today's plan extended by a fresh one (hook: a list or language was added
 * during the day): new to-dos and languages are added, nothing is removed. */
export const extendPlan = (stored: DayPlan, fresh: DayPlan): DayPlan => {
  const keys = new Set(stored.todos.map((t) => t.key));
  const langs = new Set(stored.langs.map((l) => l.lang));
  return {
    ...stored,
    rules: Math.max(stored.rules ?? 1, fresh.rules ?? 1),
    todos: [...stored.todos, ...fresh.todos.filter((t) => !keys.has(t.key))],
    langs: [
      ...stored.langs.map((l) => {
        const f = fresh.langs.find((x) => x.lang === l.lang);
        const exams = new Set(l.exams.map((e) => e.id));
        return f ? { ...l, exams: [...l.exams, ...f.exams.filter((e) => !exams.has(e.id))] } : l;
      }),
      ...fresh.langs.filter((l) => !langs.has(l.lang)),
    ],
  };
};

/** Today's plan trimmed to a fresh one (hook: a list was deleted, unassigned
 * or paused during the day): required to-dos that are still open and no
 * longer in the fresh plan go; done and optional ones stay (the record of the
 * day). Languages without to-dos left go too. */
export const prunePlan = (stored: DayPlan, fresh: DayPlan, done: ReadonlySet<string>): DayPlan => {
  const keys = new Set(fresh.todos.map((t) => t.key));
  const todos = stored.todos.filter((t) => t.optional || done.has(t.key) || keys.has(t.key));
  const langs = new Set(todos.map((t) => t.lang));
  return { ...stored, todos, langs: stored.langs.filter((l) => langs.has(l.lang)) };
};

export { EXAM_INTRO_DONE_DAYS };
