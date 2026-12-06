/** How well the kid knew the word. The learning UI only sends again (falsch)
 * and good (richtig); "hard" may still appear in older stored answers. */
export type Grade = 'again' | 'hard' | 'good';
export const GRADES: readonly Grade[] = ['again', 'hard', 'good'];

export const DAY = 24 * 60 * 60 * 1000;

/** Due dates fall on the start of a local day so a word "due in 1 day" is
 * due tomorrow morning, not tomorrow at the minute it was learned. */
export const startOfDayPlus = (now: number, days: number): number => {
  if (days <= 0) return now;
  const d = new Date(now + days * DAY);
  // Workers run in UTC; 03:00 UTC is early morning in Germany all year.
  d.setUTCHours(3, 0, 0, 0);
  return d.getTime() > now ? d.getTime() : now;
};
