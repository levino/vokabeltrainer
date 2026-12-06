import { type Scheduler, startOfDayPlus } from './types';

/**
 * Leitner-Kartei: the classic card box from school. Five compartments; a word
 * known moves one box up, a word not known falls back to box 1, "fast"
 * stays where it is. Each box has a fixed review interval.
 */
export interface LeitnerState {
  box: number;
}

export const LEITNER_INTERVALS_DAYS = [1, 2, 4, 8, 16, 32] as const;
export const LEITNER_BOXES = LEITNER_INTERVALS_DAYS.length;

export const leitner: Scheduler<LeitnerState> = {
  name: 'leitner',
  label: 'Lernkartei (Leitner)',
  description:
    'Klassische Karteikasten-Methode mit 6 Fächern: gewusst → ein Fach weiter, nicht gewusst → zurück ins erste Fach. Leicht zu verstehen, gut für Kinder.',
  init: () => ({ box: 0 }),
  review: (state, grade, now) => {
    const box =
      grade === 'good'
        ? Math.min(state.box + 1, LEITNER_BOXES)
        : grade === 'again'
          ? 1
          : Math.max(state.box, 1);
    const days = LEITNER_INTERVALS_DAYS[box - 1];
    return { state: { box }, dueAt: startOfDayPlus(now, days) };
  },
  mastery: (s) => s.box / LEITNER_BOXES,
};
