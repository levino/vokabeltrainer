/** How well the kid knew the word, as judged by the kid after revealing. */
export type Grade = 'again' | 'hard' | 'good';
export const GRADES: readonly Grade[] = ['again', 'hard', 'good'];

export type AlgorithmName = 'leitner' | 'sm2' | 'fsrs';
export const ALGORITHMS: readonly AlgorithmName[] = ['leitner', 'sm2', 'fsrs'];

export const DAY = 24 * 60 * 60 * 1000;

/** A scheduler is a pair of pure functions over its own JSON-able state. */
export interface Scheduler<S> {
  readonly name: AlgorithmName;
  readonly label: string;
  readonly description: string;
  init(now: number): S;
  review(state: S, grade: Grade, now: number): { state: S; dueAt: number };
  /** 0..1, how far the card has come. Used for progress bars. */
  mastery(state: S): number;
}

/** Due dates fall on the start of a local day so a word "due in 1 day" is
 * due tomorrow morning, not tomorrow at the minute it was learned. */
export const startOfDayPlus = (now: number, days: number): number => {
  if (days <= 0) return now;
  const d = new Date(now + days * DAY);
  // Workers run in UTC; 03:00 UTC is early morning in Germany all year.
  d.setUTCHours(3, 0, 0, 0);
  return d.getTime() > now ? d.getTime() : now;
};
