import { type Readiness, shortDate, weekdayOf } from '../exam';
import { WEEKDAYS, weekday } from './rules';

/** Traffic lights for parents: "is my kid on track?" at a glance. Pure
 * functions (loaded by store.ts#kidOverview), shared by the parent pages and
 * the MCP tool kid_progress. Day numbers are UTC days as everywhere in
 * gamification (rules.ts#dayIndex). */

/** green = everything of "Heute zu tun" done, yellow = something practised,
 * red = nothing practised, open = today with nothing done yet, none = before
 * the kid existed. */
export type Light = 'green' | 'yellow' | 'red' | 'open' | 'none';

export const STATUS_DAYS = 14;

export interface DayLight {
  day: number;
  /** "Mo" … "So". */
  label: string;
  light: Light;
  today: boolean;
}

/** The last `n` days (oldest first) as traffic lights. */
export const dayLights = (
  today: number,
  practisedDays: number[],
  activeDays: number[],
  firstDay: number,
  n = STATUS_DAYS,
): DayLight[] => {
  const green = new Set(practisedDays);
  const active = new Set(activeDays);
  return Array.from({ length: n }, (_, i) => {
    const day = today - n + 1 + i;
    const light: Light =
      day < firstDay ? 'none' : green.has(day) ? 'green' : active.has(day) ? 'yellow' : day === today ? 'open' : 'red';
    return { day, label: WEEKDAYS[weekday(day)], light, today: day === today };
  });
};

export type StatusLevel = 'green' | 'yellow' | 'red' | 'new';

export interface KidStatus {
  level: StatusLevel;
  /** "Auf Kurs", "Etwas wenig", "Braucht Anstoß", "Gerade gestartet". */
  label: string;
  /** "an 6 von 7 Tagen geübt, an 5 alles geschafft". */
  detail: string;
}

/**
 * Overall status from the last 7 days:
 * - The window is the last 7 days up to today if something was practised
 *   today, otherwise up to yesterday (an open morning never counts against
 *   the kid). Days before the kid was created are left out; thresholds scale
 *   with the window (k of 7 → ceil(k · n / 7)).
 * - "Auf Kurs" (green): practised on at least 5 of 7 days, on at least 4 of
 *   them everything of "Heute zu tun" done.
 * - "Etwas wenig" (yellow): practised on at least 2 of 7 days.
 * - "Braucht Anstoß" (red): practised on at most 1 of 7 days.
 * - "Gerade gestartet": the kid is new and has not practised yet.
 */
export const kidStatus = (lights: DayLight[]): KidStatus => {
  const todayLight = lights.at(-1);
  const end = todayLight && (todayLight.light === 'green' || todayLight.light === 'yellow') ? lights.length : lights.length - 1;
  const window = lights.slice(Math.max(0, end - 7), end).filter((d) => d.light !== 'none');
  const n = window.length;
  const green = window.filter((d) => d.light === 'green').length;
  const active = green + window.filter((d) => d.light === 'yellow').length;
  const need = (k: number) => Math.ceil((k * n) / 7);
  const detail =
    n === 0
      ? 'noch keine Übungstage'
      : `an ${active} von ${n} ${n === 1 ? 'Tag' : 'Tagen'} geübt${green ? `, an ${green} alles geschafft` : ''}`;
  if (n === 0) return { level: 'new', label: 'Gerade gestartet', detail };
  if (active >= need(5) && green >= need(4)) return { level: 'green', label: 'Auf Kurs', detail };
  if (active >= need(2)) return { level: 'yellow', label: 'Etwas wenig', detail };
  return { level: 'red', label: 'Braucht Anstoß', detail };
};

export interface ExamStatus {
  light: 'green' | 'yellow' | 'red';
  /** "Test Do 10.12.: 5 von 7 Wörtern sitzen". */
  text: string;
}

/**
 * Readiness of the next Vokabeltest as a traffic light (exam.ts#examReadiness,
 * by days: "sitzt" = last answer right and right on two later days than the
 * day the word was met, "fast sicher" = right on one later day).
 * - green: every word sits (readiness "ready").
 * - yellow: only a few words open ("almost"), or more open but still more
 *   than 3 days to go.
 * - red: many words open with 3 days or less to go.
 */
export const examStatus = (date: string, daysLeft: number, r: Readiness): ExamStatus | null => {
  if (!r.total) return null;
  const light = r.level === 'ready' ? 'green' : r.level === 'almost' || daysLeft > 3 ? 'yellow' : 'red';
  const when = daysLeft === 0 ? 'heute' : daysLeft === 1 ? 'morgen' : `${weekdayOf(date).slice(0, 2)} ${shortDate(date)}`;
  const sit = r.total === 1 ? (r.secure ? 'Das Wort sitzt' : 'Das Wort sitzt noch nicht') : `${r.secure} von ${r.total} Wörtern sitzen`;
  return { light, text: `Test ${when}: ${sit}${r.almost ? `, ${r.almost} fast sicher` : ''}` };
};

const EMOJI: Record<Light | StatusLevel, string> = { green: '🟢', yellow: '🟡', red: '🔴', open: '⚪', none: '⚪', new: '⚪' };
const SQUARE: Record<Light, string> = { green: '🟩', yellow: '🟨', red: '🟥', open: '⬜', none: '▫️' };

/** The same summary as text (MCP kid_progress). */
export const statusLines = (o: { status: KidStatus; days: DayLight[]; exam: ExamStatus | null }) => [
  `Status: ${EMOJI[o.status.level]} ${o.status.label} (${o.status.detail}; letzte 7 Tage)`,
  `Letzte ${o.days.length} Tage: ${o.days.map((d) => SQUARE[d.light]).join('')} (älteste zuerst, rechts heute; 🟩 alles von „Heute zu tun“ erledigt, 🟨 etwas geübt, 🟥 nichts geübt)`,
  ...(o.exam ? [`${EMOJI[o.exam.light]} ${o.exam.text}`] : []),
];
