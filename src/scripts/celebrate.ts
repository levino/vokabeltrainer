import type { Celebration } from '../lib/gamification/store';

/** Reports a finished round and – only when it unlocked a badge – shows a
 * short surprise (emoji and name, no rule, no points) with CSS confetti
 * (none with prefers-reduced-motion). Kids never see a list of badges or
 * what is still to get: badges come as a surprise. No libraries. */

const ROUNDS = 'vt-rounds';
const OUTBOX = 'vt-outbox';

interface RoundReport {
  kidId: string;
  roundId: string;
  mode: string;
  cards: number;
  firstTryGood: number;
  startedAt: number;
  /** Visible time of the round (ms): booked on the day it was played, also when sent later. */
  durationMs?: number;
  /** Tasks of the round (it counts with at least half of them answered). */
  tasks?: number;
  /** What the round was about ("Heute zu tun": language × style). */
  listId?: string | null;
  examId?: string | null;
  lang?: string | null;
  style?: string | null;
}

const loadPending = (): RoundReport[] => {
  try {
    return JSON.parse(localStorage.getItem(ROUNDS) ?? '[]');
  } catch {
    return [];
  }
};
const savePending = (r: RoundReport[]) => localStorage.setItem(ROUNDS, JSON.stringify(r));

const post = async (r: RoundReport): Promise<Celebration | null | 'retry'> => {
  const res = await fetch('/api/rounds', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(r),
  }).catch(() => null);
  if (!res || res.status >= 500 || res.status === 401) return 'retry';
  return res.ok ? ((await res.json()) as Celebration) : null;
};

/** Rounds whose report did not get through earlier (offline): book them now,
 * without celebrating. Called by src/scripts/pwa.ts on every page once the
 * learning outbox is empty (the answers must arrive before their round). */
let flushingRounds = false;
export const flushPendingRounds = async () => {
  if (flushingRounds) return;
  flushingRounds = true;
  try {
    for (const r of loadPending()) {
      if ((await post(r)) === 'retry') return;
      savePending(loadPending().filter((x) => x.roundId !== r.roundId));
    }
  } finally {
    flushingRounds = false;
  }
};

/** Waits until the learning outbox has delivered every answer of the round,
 * so the server counts them (at most ~15 s, then reports anyway). */
const outboxDrained = async () => {
  for (let i = 0; i < 50; i++) {
    const box = localStorage.getItem(OUTBOX);
    if (!box || box === '[]') return;
    await new Promise((r) => setTimeout(r, 300));
  }
};

const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

/** Hook for the learning page: call once when the round is done. */
export const reportRound = async (opts: {
  kidId: string;
  mode: string;
  cards: number;
  firstTryGood: number;
  /** When the round started (points since then are summed up). */
  startedAt: number;
  durationMs?: number;
  tasks?: number;
  /** Given by the page, so a reload after the round never counts twice. */
  roundId?: string;
  listId?: string | null;
  examId?: string | null;
  lang?: string | null;
  style?: string | null;
}) => {
  const report: RoundReport = {
    kidId: opts.kidId,
    roundId: opts.roundId ?? newId(),
    mode: opts.mode,
    cards: opts.cards,
    firstTryGood: opts.firstTryGood,
    startedAt: opts.startedAt,
    durationMs: opts.durationMs,
    tasks: opts.tasks,
    listId: opts.listId ?? null,
    examId: opts.examId ?? null,
    lang: opts.lang ?? null,
    style: opts.style ?? null,
  };
  savePending([...loadPending(), report]);
  await outboxDrained();
  const c = await post(report);
  if (c === 'retry') return;
  savePending(loadPending().filter((x) => x.roundId !== report.roundId));
  if (c) celebrate(c);
};

// ─────────────────────────────────── display ───────────────────────────────────

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const CSS = `
.vt-cel { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 1rem; background: rgba(31, 41, 51, 0.45); animation: vt-fade 0.25s ease-out; }
.vt-cel-card { position: relative; z-index: 2; background: white; border-radius: 28px; padding: 1.6rem 1.4rem 1.3rem; max-width: 26rem; width: 100%; text-align: center; box-shadow: 0 20px 60px rgba(0,0,0,0.25); animation: vt-pop 0.45s cubic-bezier(.2,1.6,.4,1); max-height: 92dvh; overflow: auto; }
.vt-cel-card h2 { margin: 0.2rem 0 0.4rem; font-size: 1.8rem; }
.vt-cel ul { list-style: none; padding: 0; margin: 0.8rem 0; display: grid; gap: 0.6rem; }
.vt-cel .badge { display: flex; gap: 0.7rem; align-items: center; justify-content: center; background: #fffbeb; border: 2px solid #fcd34d; border-radius: 18px; padding: 0.6rem 0.8rem; }
.vt-cel .badge .em { font-size: 2.6rem; animation: vt-wiggle 1s ease-in-out 0.4s 2; }
.vt-cel .badge strong { font-size: 1.25rem; }
.vt-cel-actions { display: flex; justify-content: center; margin-top: 1rem; }
.vt-confetti { position: fixed; inset: 0; pointer-events: none; overflow: hidden; z-index: 1; }
.vt-confetti i { position: absolute; top: -2rem; left: var(--x); width: 0.7rem; height: 1.1rem; background: var(--c); border-radius: 2px; opacity: 0.9; transform: rotate(var(--r)); animation: vt-fall var(--t) linear var(--d) forwards; }
.vt-confetti i:nth-child(3n) { border-radius: 50%; width: 0.8rem; height: 0.8rem; }
@keyframes vt-fall { to { transform: translate(var(--dx), 110vh) rotate(calc(var(--r) + 720deg)); } }
@keyframes vt-pop { from { transform: scale(0.6); opacity: 0; } to { transform: scale(1); opacity: 1; } }
@keyframes vt-fade { from { opacity: 0; } }
@keyframes vt-wiggle { 25% { transform: rotate(-12deg) scale(1.15); } 75% { transform: rotate(12deg) scale(1.15); } }
@media (prefers-reduced-motion: reduce) {
  .vt-confetti { display: none; }
  .vt-cel, .vt-cel-card, .vt-cel .badge .em { animation: none; }
}`;

const injectCss = () => {
  if (document.getElementById('vt-celebrate-css')) return;
  const s = el('style');
  s.id = 'vt-celebrate-css';
  s.textContent = CSS;
  document.head.appendChild(s);
};

const COLORS = ['#f59e0b', '#10b981', '#3b82f6', '#ec4899', '#8b5cf6', '#ef4444', '#facc15'];
const confetti = () => {
  const box = el('div', 'vt-confetti');
  box.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 80; i++) {
    const p = el('i');
    p.style.setProperty('--x', `${Math.random() * 100}vw`);
    p.style.setProperty('--dx', `${(Math.random() - 0.5) * 30}vw`);
    p.style.setProperty('--c', COLORS[i % COLORS.length]);
    p.style.setProperty('--r', `${Math.random() * 360}deg`);
    p.style.setProperty('--t', `${2.2 + Math.random() * 2}s`);
    p.style.setProperty('--d', `${Math.random() * 0.8}s`);
    box.appendChild(p);
  }
  setTimeout(() => box.remove(), 6000);
  return box;
};

/** A badge unlocked by the round/test: a small surprise with its emoji and
 * name. Nothing else (points, levels, goals) is shown to the kid. */
export const celebrate = (c: Celebration) => {
  const n = c.newAchievements.length;
  if (!n) return;
  injectCss();
  const overlay = el('div', 'vt-cel');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'vt-cel-title');
  const card = el('div', 'vt-cel-card');
  const title = el('h2', undefined, n === 1 ? 'Überraschung! 🎉' : `${n} Überraschungen! 🎉`);
  title.id = 'vt-cel-title';
  card.appendChild(title);
  const ul = el('ul');
  for (const b of c.newAchievements) {
    const li = el('li', 'badge');
    li.dataset.code = b.code;
    li.appendChild(el('span', 'em', b.emoji));
    li.appendChild(el('strong', undefined, b.times > 1 ? `${b.name} ×${b.times}` : b.name));
    ul.appendChild(li);
  }
  card.appendChild(ul);
  const actions = el('div', 'vt-cel-actions');
  const ok = el('button', 'btn-big vt-cel-ok', 'Weiter ▶');
  ok.type = 'button';
  actions.appendChild(ok);
  card.appendChild(actions);
  overlay.appendChild(confetti());
  overlay.appendChild(card);

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  ok.onclick = close;
  overlay.onclick = (e) => e.target === overlay && close();
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(overlay);
  ok.focus();
};
