import { berlinDate, berlinDayStart } from './days';

/** How well the kid knew the word. The learning UI only sends again (falsch)
 * and good (richtig); "hard" may still appear in older stored answers. */
export type Grade = 'again' | 'hard' | 'good';
export const GRADES: readonly Grade[] = ['again', 'hard', 'good'];

export const DAY = 24 * 60 * 60 * 1000;

/** Due dates fall on the morning of a German calendar day (04:00, like Anki's
 * day start) so a word "due in 1 day" is due tomorrow morning, not tomorrow
 * at the minute it was learned – also when it was learned after midnight. */
export const DAY_STARTS_AT_HOUR = 4;
export const startOfDayPlus = (now: number, days: number): number => {
  if (days <= 0) return now;
  const target = new Date(Date.parse(`${berlinDate(now)}T12:00:00Z`) + Math.round(days) * DAY).toISOString().slice(0, 10);
  const t = berlinDayStart(Date.parse(`${target}T12:00:00Z`)) + DAY_STARTS_AT_HOUR * 3_600_000;
  return t > now ? t : now;
};
