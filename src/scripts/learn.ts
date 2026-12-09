import type { SessionCard } from '../lib/db';
import { type ExamItemState, examReadiness } from '../lib/exam';
import { withAnswer } from '../lib/srs/days';
import { languageName } from '../lib/langs';
import { endRepeatCount, MIN_ANSWERED_SHARE, ROUND_TIME_MS } from '../lib/packages';
import type { PronLevel, SpokenVerdict, WordScore } from '../lib/speech';
import { canSpeak, configureSpeech, speak, stopSpeaking } from './audio';
import { reportRound } from './celebrate';
import { buzz } from './page';
import { localRound, markRoundOver, newId, saveLocalProgress, syncChanged } from './offline';
import { MicError, micOpen, micSupported, openMic, type Recording, releaseMic, startRecording } from './recorder';
import { REPORT_CLOSED_EVENT, type ReportClosed } from './report';

/** Every answer is checked by the app (plan section B): multiple choice, or
 * spoken and checked by speech recognition – right (good), "fast richtig"
 * (hard: a small slip, the correction is shown) or wrong (again). A right
 * multiple-choice answer is graded "hard" (recognition only, distractors.ts). */
type Grade = 'again' | 'hard' | 'good';
type Style = 'mc' | 'oral';
interface Payload {
  kidId: string;
  kidName: string;
  /** Mode of the round; null = the page shows the chooser (no script work). */
  style: Style | null;
  cards: SessionCard[];
  home: string;
  /** Azure TTS is set up; otherwise the browser's voice reads. */
  serverVoices: boolean;
  /** Practice only (the wrong words after a written test): not reported as a round. */
  practiceOnly: boolean;
  /** Reported to /api/rounds when the round is finished ("Heute zu tun"). */
  round: { id: string; mode: string; listId: string | null; examId: string | null; lang: string | null };
  /** Tasks in this round (questions; a "Kennenlernen" card is no task). */
  roundSize: number;
  /** The kid chose the package size (then "Noch eine Runde" is offered). */
  explicit: boolean;
  /** Exam round: readiness feedback after the round. */
  exam: { id: string; name: string; date: string; daysLeft: number; items: ExamItemState[] } | null;
  /** A round of "Heute zu tun" started earlier today: where the kid left off. */
  resume: RoundProgress | null;
  /** Store the progress with every answer (rounds of "Heute zu tun", db.ts#saveRoundProgress). */
  saveProgress: boolean;
}
/** Same shape as db.ts RoundProgress. */
interface RoundProgress {
  pos: number;
  attempts: number;
  firstTryGood: number;
  missed: number[];
  elapsedMs: number;
}
interface QueueItem {
  card: SessionCard;
  /** Position in data.cards. */
  index: number;
  /** First showing counts for the schedule; the end repeat ("Zum Schluss nochmal") is practice. */
  repeat: boolean;
}
interface Answer {
  /** Made here: a resend (offline sync, lost reply) is stored once (/api/review). */
  id: string;
  kidId: string;
  vocabId: string;
  direction: string;
  grade: Grade;
  mode: 'learn' | 'practice';
  style: Style;
  at: number;
  /** The round's progress after this answer (to-do rounds). */
  round?: { id: string; progress: RoundProgress };
}
type SpokenResult = SpokenVerdict & { expected: string; lang: string };

/** "Richtig!" stays this long before the next card comes by itself. */
const AUTO_NEXT_MS = 1500;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// ───────────── outbox: answers survive flaky Wi-Fi and page reloads ─────────────
const OUTBOX = 'vt-outbox';
const loadOutbox = (): (Answer & { url?: string })[] => {
  try {
    return JSON.parse(localStorage.getItem(OUTBOX) ?? '[]');
  } catch {
    return [];
  }
};
let flushing = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const offline = (on: boolean) => {
  const o = document.getElementById('offline');
  if (o) o.hidden = !on;
};
const flush = async () => {
  if (flushing) return;
  flushing = true;
  try {
    let box = loadOutbox();
    while (box.length) {
      const { url, ...body } = box[0];
      // Entries for other endpoints (an unreleased round endpoint) are dropped: rounds go through celebrate.ts.
      const res =
        url && url !== '/api/review'
          ? new Response(null, { status: 410 })
          : await fetch('/api/review', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }).catch(() => null);
      if (!res || res.status >= 500 || res.status === 401) {
        offline(true);
        retryTimer ??= setTimeout(() => {
          retryTimer = null;
          void flush();
        }, 5000);
        return;
      }
      box = loadOutbox().slice(1);
      localStorage.setItem(OUTBOX, JSON.stringify(box));
      syncChanged();
    }
    offline(false);
  } finally {
    flushing = false;
  }
};
/** Resolves when the outbox is empty, at the latest after `ms`. */
const whenSent = async (ms = 3000) => {
  const until = Date.now() + ms;
  while (loadOutbox().length && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
};
const send = (a: Answer) => {
  localStorage.setItem(OUTBOX, JSON.stringify([...loadOutbox(), a]));
  syncChanged();
  void flush();
};

// ─────────────────────────────── spoken answers ───────────────────────────────

/** Sends a clip to /api/speech. `target` "foreign" = pronunciation practice
 * of the foreign word (reference text = the word, no grade). */
const checkSpoken = async (card: SessionCard, wav: Blob, target: 'answer' | 'foreign') => {
  const q = new URLSearchParams({ vocab: card.vocabId, direction: card.direction, target });
  const res = await fetch(`/api/speech?${q}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav }).catch(() => null);
  if (!res) return { ok: false as const, status: 0, reason: 'offline', error: 'Keine Verbindung – mündlich geht nur mit Internet.' };
  const body = (await res.json().catch(() => ({}))) as Partial<SpokenResult> & { error?: string; reason?: string };
  if (!res.ok) return { ok: false as const, status: res.status, reason: body.reason ?? 'unavailable', error: body.error ?? 'Das hat nicht geklappt.' };
  return { ok: true as const, result: body as SpokenResult };
};

/** Claude's tip: `text` (null: not set up), or `error` when it failed. */
const askComment = async (card: SessionCard, r: SpokenResult, target: 'answer' | 'foreign'): Promise<{ text: string | null; error?: string }> => {
  const res = await fetch('/api/speech/comment', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      vocabId: card.vocabId,
      direction: card.direction,
      target,
      heard: r.heard,
      correct: r.correct,
      pronunciation: r.pronunciation,
      weakWords: r.weakWords,
    }),
  }).catch(() => null);
  if (!res) return { text: null, error: 'Keine Verbindung – der Tipp kommt nicht.' };
  const body = (await res.json().catch(() => ({}))) as { comment?: string | null; error?: string };
  if (!res.ok) return { text: null, error: body.error ?? 'Der Tipp hat gerade nicht geklappt, bitte später noch mal.' };
  return { text: body.comment ?? null };
};

/** Same thresholds as src/lib/speech.ts (wordLevel), duplicated to keep the bundle small. */
const wordClass = (w: Pick<WordScore, 'accuracy' | 'error'>) => {
  if (w.error === 'Omission') return 'w bad omitted';
  const lvl = w.accuracy >= 80 ? 'green' : w.accuracy >= 60 ? 'yellow' : 'red';
  const l = w.error === 'Mispronunciation' && lvl === 'green' ? 'yellow' : lvl;
  return l === 'green' ? 'w' : l === 'yellow' ? 'w weak' : 'w bad';
};
const LIGHT_TEXT: Record<PronLevel, string> = { green: 'Super ausgesprochen!', yellow: 'Fast – noch ein bisschen üben.', red: 'Das üben wir noch.' };

/** A cached to-do round that was already finished on this tablet (offline mode): nothing to play. */
const roundOver = (home: string) => {
  const card = document.querySelector('#intro .intro-card');
  if (card) {
    card.replaceChildren(el('div', 'intro-icon', '✅'), el('h1', undefined, 'Diese Runde ist schon vorbei'), el('p', 'big', 'Eine neue Runde gibt es, sobald du wieder online bist.'));
  }
  const btn = document.getElementById('start');
  if (btn) {
    btn.textContent = 'Zurück';
    btn.removeAttribute('disabled');
    btn.onclick = () => location.assign(home);
  }
};

// ─────────────────────────────────── session ───────────────────────────────────
/** Starts the learning page; returns the cleanup for leaving the page. */
export const start = (): (() => void) | void => {
  const data = JSON.parse($('session-data').textContent ?? '{}') as Payload;
  void flush();
  if (!data.style || !data.cards.length) return; // the mode chooser is plain links; nothing to learn: the empty screen
  configureSpeech({ serverVoices: data.serverVoices, kidId: data.kidId });
  // Offline mode (offline.ts): the page may be the copy downloaded earlier – go on where this tablet
  // got to, and don't play a round again that was already finished here.
  const local = data.saveProgress ? localRound(data.round.id, data.resume) : { resume: data.resume, over: false };
  if (local.over) return roundOver(data.home);
  const resume = local.resume;
  const queue: QueueItem[] = data.cards.map((card, index) => ({ card, index, repeat: false })).slice(resume?.pos ?? 0);
  /** Time the page was visible since "Los geht's" (the time cap counts only that, audit §1.6). */
  let visibleMs = resume?.elapsedMs ?? 0;
  let visibleSince: number | null = null;
  const elapsed = () => visibleMs + (visibleSince != null ? Date.now() - visibleSince : 0);
  const trackVisibility = () => {
    if (document.visibilityState === 'visible') visibleSince ??= Date.now();
    else if (visibleSince != null) {
      visibleMs += Date.now() - visibleSince;
      visibleSince = null;
    }
  };
  /** Cards answered wrong in the regular part, in answer order (for "Zum Schluss nochmal"). */
  const missed: SessionCard[] = (resume?.missed ?? []).map((i) => data.cards[i]).filter((c): c is SessionCard => !!c);
  /** First answer per card in this round (for the exam feedback). */
  const firstGrade = new Map<string, Grade>();
  /** The round is limited by effort, not by outcome: `total` different cards
   * (right or wrong, at most roundSize) or ROUND_TIME_MS. Then the words
   * answered wrong come back once more at the end ("Zum Schluss nochmal",
   * see endRepeatCount); the rest is FSRS's job (src/lib/packages.ts). */
  const total = Math.max(0, Math.min(data.roundSize || 10, data.cards.filter((c) => !c.intro).length));
  let startedAt = Date.now();
  /** Answers in the regular part. */
  let attempts = resume?.attempts ?? 0;
  let firstTryGood = resume?.firstTryGood ?? 0;
  /** Cards of data.cards through (the regular part). */
  let pos = resume?.pos ?? 0;
  /** End repeat: null = still in the regular part. */
  let repeatPhase: { total: number; done: number; fixed: number } | null = null;
  /** The current card was already praised (oral verdict or auto-next). */
  let praised = false;
  let current: QueueItem | null = null;
  let alive = true;
  /** Oral round (spoken answers, checked by speech recognition). */
  const oral = data.style === 'oral';
  /** This card is answered by speaking (its answer language can be recognised). */
  let cardOral = false;
  /** This card is multiple choice (a new word, src/lib/distractors.ts). */
  let cardMc = false;
  /** The grade the app decided for a spoken answer (the kid may flip it). */
  let decided: Grade | null = null;
  /** The card's recording, started when the card is shown (oral mode). */
  let recording: Recording | null = null;
  let busy = false;
  /** Best pronunciation score of the current card (for "Besser! 72 → 88"). */
  let bestScore: number | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      timers.delete(id);
      if (alive) fn();
    }, ms);
    timers.add(id);
  };

  /** Reads a text of the current card (Azure clip); `anchor` shows „Kein Ton verfügbar“ if it fails. */
  const say = (text: string, lang: string, anchor?: HTMLElement | null) =>
    speak(text, lang, { anchor, vocabId: current?.card.vocabId ?? null, listId: current?.card.listId ?? null });

  /** The recognised spoken answer of the current card (for "Problem melden"). */
  let spoken: SpokenResult | null = null;

  /** Tells the "Problem melden" button which card is on screen. Event
   * contract (CardContext): src/scripts/report.ts / src/components/ReportProblem.astro. */
  const cardEvent = (phase: 'shown' | 'revealed' | 'answered', grade: Grade | null = decided) => {
    const c = current?.card;
    const detail = c && {
      phase,
      kidId: data.kidId,
      vocabId: c.vocabId,
      listId: c.listId,
      listName: c.listName,
      direction: c.direction,
      prompt: c.prompt,
      promptLang: c.promptLang,
      answer: c.answer,
      answerLang: c.answerLang,
      style: cardMc ? 'mc' : 'oral',
      mode: current?.repeat || c.intro || c.practice ? 'practice' : data.round.mode,
      serverVoices: data.serverVoices,
      answerGiven: spoken?.heard ?? null,
      grade,
      autoGrade: spoken ? (spoken.correct ? 'good' : 'again') : null,
      pronunciation: spoken?.pronunciation ? { score: spoken.pronunciation.score, weakWords: spoken.weakWords } : null,
    };
    document.dispatchEvent(new CustomEvent('vt:card', { detail: detail ?? null }));
  };

  if (!total) return;

  const notice = (text: string | null) => {
    $('notice').textContent = text ?? '';
    $('notice').hidden = !text;
  };
  const sessionNotice: string | null = null;
  /** No microphone: the oral round cannot be done here – a clear hint, the to-do stays open (plan section F). */
  const blockMic = (reason: 'denied' | 'unsupported' | 'failed' | 'service') => {
    cancelRecording();
    releaseMic();
    alive = false;
    current = null;
    cardEvent('shown');
    for (const id of ['intro', 'stage', 'repeat-intro', 'done']) document.getElementById(id)?.setAttribute('hidden', '');
    $('mic-block').hidden = false;
    $('mic-block-text').textContent =
      reason === 'service'
        ? 'Das Prüfen der gesprochenen Antworten klappt gerade nicht. Versuch es später noch einmal – die Aufgabe bleibt offen.'
        : reason === 'unsupported'
          ? 'Dieses Gerät oder dieser Browser kann kein Mikrofon benutzen. Mündlich üben geht hier nicht – die Aufgabe bleibt offen.'
          : reason === 'denied'
            ? 'Ich darf das Mikrofon nicht benutzen. Erlaube es, dann geht es los – die Aufgabe bleibt so lange offen.'
            : 'Das Mikrofon geht gerade nicht. Prüfe, ob es frei ist, und versuch es noch einmal – die Aufgabe bleibt offen.';
    $('mic-help').hidden = reason === 'service';
  };
  /** Answers are multiple choice or spoken. */
  const styleNow = (): Style => (cardMc ? 'mc' : 'oral');

  const foreignOf = (c: SessionCard) =>
    c.direction === 'to_native' ? { text: c.prompt, lang: c.promptLang } : { text: c.answer, lang: c.answerLang };

  /** Regular part over: the words answered wrong come back once ("Zum
   * Schluss nochmal"), most recent ones if there are too many. */
  const startRepeat = (timeUp: boolean) => {
    const n = endRepeatCount(missed.length, timeUp);
    repeatPhase = { total: n, done: 0, fixed: 0 };
    queue.length = 0;
    if (!n) return false;
    const picked = missed.slice(-n);
    queue.push(...picked.map((card) => ({ card, index: data.cards.indexOf(card), repeat: true })));
    current = null;
    cardEvent('shown');
    cancelRecording();
    $('stage').hidden = true;
    $('repeat-intro').hidden = false;
    $('repeat-count').textContent = n === 1 ? '1 Wort' : `${n} Wörter`;
    $<HTMLSpanElement>('progress').style.width = '100%';
    $('counter').textContent = `Nochmal: 0/${n}`;
    return true;
  };
  const continueRepeat = () => {
    if ($('repeat-intro').hidden) return;
    $('repeat-intro').hidden = true;
    $('stage').hidden = false;
    show();
  };

  const show = () => {
    cancelRecording();
    current = queue.shift() ?? null;
    spoken = null;
    if (!current) {
      cardEvent('shown');
      return done();
    }
    const c = current.card;
    decided = null;
    busy = false;
    bestScore = null;
    praised = false;
    // "Kennenlernen" cards are not asked: seen and heard once.
    cardMc = !!c.mc?.length && !c.intro;
    cardOral = oral && !c.intro && !cardMc;
    $('list-name').textContent = c.listName;
    $('new-badge').hidden = !c.isNew || current.repeat || !!c.intro;
    $('meet-badge').hidden = !c.intro;
    $('meet').hidden = true;
    $('cram-badge').hidden = !current.repeat;
    $('extra-badge').hidden = !c.extra || current.repeat;
    $('prompt-lang').textContent = languageName(c.promptLang);
    $('prompt').textContent = c.prompt;
    $('speak-prompt').hidden = !canSpeak(c.promptLang);
    $('answer-lang').textContent = languageName(c.answerLang);
    $('answer').textContent = c.answer;
    $('speak-answer').hidden = !canSpeak(c.answerLang);
    $('example').textContent = c.example ?? '';
    $('example').hidden = !c.example;
    $('notes').textContent = c.notes ?? '';
    $('notes').hidden = !c.notes;
    notice(sessionNotice);
    $('hint').textContent = `Sag die Lösung auf ${languageName(c.answerLang)} und tippe auf „Prüfen“.`;
    $('oral-ask').hidden = !cardOral;
    $('skip').hidden = true;
    $('dunno').hidden = false;
    $('checking').hidden = true;
    $('hint').hidden = false;
    $('ask').hidden = false;
    $('answer-box').hidden = true;
    $('oral-grade').hidden = true;
    $('mc').hidden = true;
    $('mc-wrong').hidden = true;
    $('verdict').hidden = true;
    $('oral-result').hidden = true;
    $('comment').hidden = true;
    $('practice-result').hidden = true;
    $('pron').hidden = true;
    document.querySelector('.cardarea')?.scrollTo({ top: 0 });
    $('extra-badge').hidden = !c.practice || current.repeat || !!c.intro;
    if (repeatPhase) {
      $('counter').textContent = `Nochmal: ${repeatPhase.done + 1}/${repeatPhase.total}`;
      $<HTMLSpanElement>('progress').style.width = '100%';
    } else {
      $('counter').textContent = `${attempts} / ${total}`;
      $<HTMLSpanElement>('progress').style.width = `${(attempts / total) * 100}%`;
    }
    const pc = $('prompt-card');
    pc.classList.remove('enter');
    void pc.offsetWidth;
    pc.classList.add('enter');
    if (c.intro) return meet(c);
    if (cardMc) return askMc(c);
    if (cardOral) void listen(c);
    cardEvent('shown');
  };

  /** "Kennenlernen": a new word with its meaning, read out, to copy once – no question, no grade. */
  const meet = (c: SessionCard) => {
    $('ask').hidden = true;
    $('answer-box').hidden = false;
    $('meet').hidden = false;
    $('meet-hint').textContent = 'Neues Wort! Hör gut zu und sprich es einmal nach.';
    $('hear-right').hidden = true;
    $('practice').hidden = true;
    void say(c.prompt, c.promptLang, $('speak-prompt'));
    cardEvent('shown');
  };
  /** Multiple choice: the prompt and big option buttons. Right: green,
   * "Richtig!", next card by itself (graded "hard"); wrong: red, the right one
   * green, the answer shown, "Weiter" (graded "again"). */
  const askMc = (c: SessionCard) => {
    $('oral-ask').hidden = true;
    $('hint').textContent = 'Tippe auf die richtige Antwort.';
    const box = $('mc');
    box.replaceChildren();
    // The options can be read out (without choosing them).
    const readable = canSpeak(c.answerLang);
    (c.mc ?? []).forEach((text, i) => {
      const row = el('div', 'opt');
      const b = el('button', 'choice', text);
      b.type = 'button';
      b.dataset.key = String(i + 1);
      b.onclick = () => chooseMc(c, b);
      row.appendChild(b);
      if (readable) {
        const sp = el('button', 'opt-speak', '🔊');
        sp.type = 'button';
        sp.setAttribute('aria-label', `„${text}“ vorlesen`);
        sp.onclick = () => void say(text, c.answerLang, sp);
        row.appendChild(sp);
      }
      box.appendChild(row);
    });
    box.hidden = false;
    // New foreign words are heard once; oral rounds read every foreign prompt.
    if (c.direction === 'to_native' && (c.isNew || oral)) void say(c.prompt, c.promptLang, $('speak-prompt'));
    cardEvent('shown');
  };
  const chooseMc = (c: SessionCard, chosen: HTMLButtonElement) => {
    if (current?.card !== c || $('mc').hidden || chosen.disabled) return;
    const right = chosen.textContent === c.answer;
    $('mc')
      .querySelectorAll<HTMLButtonElement>('.choice')
      .forEach((b) => {
        b.disabled = true;
        if (b.textContent === c.answer) b.classList.add('right');
      });
    if (!right) chosen.classList.add('wrong');
    const f = foreignOf(c);
    if (right) {
      decided = 'hard';
      void say(f.text, f.lang);
      return autoNext(c, 'hard');
    }
    buzz([10, 40, 10]);
    decided = 'again';
    $('hint').hidden = true;
    $('answer-box').hidden = false;
    $('hear-right').hidden = !canSpeak(f.lang);
    $('practice').hidden = true;
    $('oral-result').hidden = false;
    $('heard').textContent = '';
    $('mc-wrong').hidden = false;
    void say(f.text, f.lang, $('hear-right'));
    cardEvent('revealed');
  };

  /** Next after "Kennenlernen": no task, nothing is graded or sent. */
  const meetDone = () => {
    if (!current?.card.intro || $('meet').hidden) return;
    stopSpeaking();
    const timeUp = elapsed() > ROUND_TIME_MS;
    if (timeUp || !queue.length) {
      if (startRepeat(timeUp)) return;
    }
    show();
  };

  /** Shows the answer with the oral result view (verdict, Weiter). */
  const reveal = () => {
    if (!current) return;
    cancelRecording();
    $('ask').hidden = true;
    $('answer-box').hidden = false;
    $('oral-grade').hidden = false;
    $('oral-result').hidden = false;
    const c = current.card;
    $('prompt').textContent = c.prompt;
    const f = foreignOf(c);
    $('hear-right').hidden = !canSpeak(f.lang);
    $('practice').hidden = !canSpeak(f.lang);
    $('practice').textContent = '🗣️ Nochmal sprechen';
    cardEvent('revealed');
  };

  const grade = (g: Grade) => {
    if (!current) return;
    stopSpeaking();
    const c = current.card;
    const answer: Answer = {
      kidId: data.kidId,
      vocabId: c.vocabId,
      direction: c.direction,
      grade: g,
      // The end repeat, introductions and practice cards are practice (only the
      // first answer of a card in a round counts – due or not, see recordReview).
      mode: current.repeat || c.intro || c.practice ? 'practice' : 'learn',
      style: styleNow(),
      at: Date.now(),
      id: newId(),
    };
    /** Sent with where the round is now (after this answer). */
    const sendAnswer = () => {
      if (!data.saveProgress) return send(answer);
      const progress = { pos, attempts, firstTryGood, missed: missed.map((m) => data.cards.indexOf(m)), elapsedMs: elapsed() };
      saveLocalProgress(data.round.id, progress);
      send({ ...answer, round: { id: data.round.id, progress } });
    };
    cardEvent('answered', g);
    const key = `${c.vocabId}|${c.direction}`;
    if (repeatPhase) {
      sendAnswer();
      // End repeat: each word exactly once, right or wrong (no loop).
      repeatPhase.done++;
      if (g !== 'again') {
        repeatPhase.fixed++;
        if (!praised) praise();
      }
      return show();
    }
    if (!c.intro && !firstGrade.has(key)) firstGrade.set(key, g);
    attempts++;
    pos = Math.max(pos, current.index + 1);
    // Not known: FSRS brings it back soon (the first answer was "again"); it
    // also comes back once at the end of this round, logged as practice.
    // Receptive introductions are followed by the real question anyway.
    if (g === 'again') {
      if (!c.intro && !missed.some((m) => `${m.vocabId}|${m.direction}` === key)) missed.push(c);
    } else firstTryGood++;
    // Soft time cap (visible time): the card just answered was the last regular one.
    const timeUp = elapsed() > ROUND_TIME_MS;
    // The regular part is over: a resumed round goes straight to the end.
    if (timeUp || !queue.length) pos = data.cards.length;
    sendAnswer();
    if (timeUp || !queue.length) {
      if (startRepeat(timeUp)) return;
    }
    show();
  };

  /** A word answered wrong is right now: "Jetzt sitzt es!" for a moment (over the next card). */
  const praise = () => {
    const f = $('flash');
    f.textContent = 'Jetzt sitzt es! 🎉';
    f.hidden = false;
    buzz(12);
    later(() => {
      if (f.textContent === 'Jetzt sitzt es! 🎉') f.hidden = true;
    }, 1100);
  };

  const done = () => {
    cancelRecording();
    // The round is over: give the microphone back right away.
    releaseMic();
    $('stage').hidden = true;
    $('done').hidden = false;
    $<HTMLSpanElement>('progress').style.width = '100%';
    $('counter').textContent = `${attempts} / ${attempts}`;
    // Encouraging also after many wrong answers: the effort counts, FSRS does the rest.
    const words = (n: number) => (n === 1 ? '1 Wort' : `${n} Wörter`);
    const hard = missed.length;
    const fixed = repeatPhase?.fixed ?? 0;
    // A round counts with at least half of its tasks answered (audit §1.6).
    const enough = attempts >= Math.ceil(total * MIN_ANSWERED_SHARE);
    $('done-title').textContent = !enough ? `Schon vorbei, ${data.kidName}?` : hard > attempts / 2 ? `Geschafft, ${data.kidName}! 💪` : `Super gemacht, ${data.kidName}!`;
    $('done-text').textContent = !enough
      ? `Du hast ${attempts} von ${total} Aufgaben gemacht. Die Runde zählt ab der Hälfte – die Aufgabe bleibt noch offen.`
      : `${attempts} ${attempts === 1 ? 'Aufgabe' : 'Aufgaben'} geübt, ${words(firstTryGood)} gleich gewusst.` +
        (fixed ? ` ${words(fixed)} beim zweiten Versuch richtig. 🎉` : '') +
        (!hard ? ' Stark!' : fixed < hard ? ` Die schwierigen Wörter kommen bald wieder – so lernst du sie Schritt für Schritt.` : '');
    buzz([15, 60, 15]);
    trackVisibility();
    // Over on this tablet: a copy of this page in the offline cache isn't played again.
    if (data.saveProgress) markRoundOver(data.round.id);
    if (enough && !data.practiceOnly)
      void reportRound({
        kidId: data.kidId,
        home: data.home,
        mode: data.round.mode,
        roundId: data.round.id,
        listId: data.round.listId,
        examId: data.round.examId,
        lang: data.round.lang,
        style: data.style,
        // Different cards answered (the end repeat shows the same cards again; introductions are no tasks).
        cards: attempts,
        tasks: total,
        firstTryGood,
        startedAt,
        durationMs: elapsed(),
        mount: $('done'),
      });
    if (data.exam) {
      // Readiness with this round's first answers, by days like on the server
      // (a right answer on the day a word is met does not make it "sicher").
      const now = Date.now();
      const items = data.exam.items.map((it) => {
        const g = firstGrade.get(`${it.vocabId}|${it.direction}`);
        return g ? { ...it, ...withAnswer(it, g, now) } : it;
      });
      const fb = $('exam-feedback');
      fb.textContent = `📅 ${data.exam.name}: ${examReadiness(items, data.exam.date, data.exam.daysLeft).message}`;
      fb.hidden = false;
    }
    // Leave only once the answers are stored (or after 3 s), so the home page
    // already shows the to-do as done.
    $('done')
      .querySelectorAll<HTMLAnchorElement>('a[href]')
      .forEach((a) => {
        a.onclick = (e) => {
          e.preventDefault();
          void whenSent().then(() => location.assign(a.href));
        };
      });
  };

  // ───────────── oral mode ─────────────
  const setLevel = (level: number) => {
    $<HTMLSpanElement>('level').firstElementChild?.setAttribute('style', `width:${Math.min(100, level * 600)}%`);
  };
  /** While listening the button checks the answer; otherwise it starts listening (a tap). */
  const setListening = (on: boolean) => {
    $('rec-dot').classList.toggle('on', on);
    $('record').textContent = on || busy ? '✅ Prüfen' : '🎤 Zuhören';
    if (!on) setLevel(0);
  };
  function cancelRecording() {
    recording?.cancel();
    recording = null;
    setListening(false);
  }

  /** No microphone: the oral round stops with a hint how to allow it; nothing is booked. */
  const micFailed = (e: unknown) => blockMic(e instanceof MicError && e.reason === 'denied' ? 'denied' : 'failed');

  /** Starts listening for the current card (the stream stays open for the round). */
  async function listen(card: SessionCard) {
    if (!alive || !cardOral || current?.card !== card) return;
    cancelRecording();
    try {
      const r = await startRecording(setLevel, { manual: true });
      if (!alive || current?.card !== card) return r.cancel();
      recording = r;
      setListening(true);
    } catch (e) {
      micFailed(e);
    }
  }

  /** Recognition failed: listen again (or "Weiß ich nicht" / skip the word). */
  const notUnderstood = (card: SessionCard, msg: string) => {
    $('checking').hidden = true;
    $('oral-ask').hidden = false;
    $('hint').hidden = false;
    $('hint').textContent = `${msg} Sag es noch mal und tippe auf „Prüfen“. 🎤`;
    $('skip').hidden = false;
    busy = false;
    void listen(card);
  };
  /** "Überspringen": the word is not checked and not counted (the service had trouble). */
  const skip = () => {
    if (!current || current.card.intro || busy) return;
    cancelRecording();
    stopSpeaking();
    if (repeatPhase) repeatPhase.done++;
    const timeUp = elapsed() > ROUND_TIME_MS;
    if (!repeatPhase && (timeUp || !queue.length) && startRepeat(timeUp)) return;
    show();
  };

  /** "Prüfen": stop listening, check the clip. */
  const check = async () => {
    if (!current || busy) return;
    const card = current.card;
    const rec = recording;
    recording = null;
    setListening(false);
    if (!rec) return void listen(card);
    busy = true;
    rec.stop();
    const clip = await rec.done;
    if (!alive || current?.card !== card) return;
    if (!clip) return notUnderstood(card, 'Ich habe nichts gehört.');
    $('hint').hidden = true;
    $('oral-ask').hidden = true;
    $('checking').hidden = false;
    const r = await checkSpoken(card, clip.wav, 'answer');
    busy = false;
    if (!alive || current?.card !== card) return;
    $('checking').hidden = true;
    if (!r.ok) {
      if (r.reason === 'nothing') return notUnderstood(card, 'Ich habe nichts verstanden.');
      // The service is not set up: no oral round here (the to-do stays open).
      if (r.status === 503) return blockMic('service');
      // A hiccup: say it again, or skip the word (not counted).
      return notUnderstood(card, r.error);
    }
    showSpoken(card, r.result);
  };

  const setVerdict = (g: Grade, note?: string | null) => {
    decided = g;
    const v = $('verdict');
    v.hidden = false;
    v.className = `verdict ${g === 'hard' ? 'hard' : g}`;
    const fixedNow = g !== 'again' && !!current?.repeat;
    v.textContent = fixedNow
      ? '✅ Jetzt sitzt es! 🎉'
      : g === 'good'
        ? '✅ Richtig!'
        : g === 'hard'
          ? `🤏 Fast richtig!${note ? ` ${note}` : ''}`
          : `❌ Nicht ganz.${note ? ` ${note}` : ''}`;
    praised = fixedNow;
    // The recogniser can mishear: the kid may correct it (Quizlet's "override").
    $('override').textContent = g === 'again' ? 'War doch richtig ✅' : 'War doch falsch';
    cardEvent('answered');
  };

  const revealInCardArea = (el: HTMLElement) => {
    const area = el.closest<HTMLElement>('.cardarea');
    if (!area) return;
    const a = area.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.bottom > a.bottom) area.scrollBy({ top: Math.min(r.bottom - a.bottom + 8, r.top - a.top), behavior: 'smooth' });
  };

  const showComment = (card: SessionCard, r: SpokenResult, target: 'answer' | 'foreign') => {
    const box = $('comment');
    box.hidden = false;
    box.textContent = '💬 …';
    void askComment(card, r, target).then(({ text, error }) => {
      if (current?.card !== card) return;
      box.textContent = text ? `💬 ${text}` : (error ?? '');
      box.hidden = !text && !error;
      // The tip arrives late: if it ended up below the visible part of the
      // card area (small phones), scroll it in – never behind the buttons.
      if (text) revealInCardArea(box);
    });
  };

  /** Colours every word of the target by its accuracy, plus the traffic light and the score. */
  const renderPronunciation = (r: SpokenResult) => {
    const p = r.pronunciation;
    $('pron').hidden = !p;
    if (!p || !r.level) return;
    $('pron-light').className = `light ${r.level}`;
    $('pron-light').title = LIGHT_TEXT[r.level];
    $('pron-score').textContent = `${p.score} von 100`;
    const delta = $('pron-delta');
    if (bestScore !== null && p.score !== bestScore) {
      delta.hidden = false;
      delta.textContent = p.score > bestScore ? `Besser! ${bestScore} → ${p.score}` : `${bestScore} → ${p.score}`;
    } else delta.hidden = true;
    bestScore = Math.max(bestScore ?? 0, p.score);
    const words = $('pron-words');
    words.replaceChildren();
    for (const w of p.words) {
      if (w.error === 'Insertion') continue;
      const chip = el('span', wordClass(w), w.word);
      chip.title =
        w.error === 'Omission' ? 'nicht gehört' : w.error === 'Mispronunciation' ? `falsch ausgesprochen (${w.accuracy} von 100)` : `${w.accuracy} von 100`;
      chip.dataset.accuracy = String(w.accuracy);
      words.appendChild(chip);
    }
  };

  /** Right and well pronounced: "Richtig!" for a moment, then the next card by itself. */
  const autoNext = (card: SessionCard, g: Grade = 'good') => {
    const f = $('flash');
    praised = !!current?.repeat;
    f.textContent = praised ? 'Jetzt sitzt es! 🎉' : '✅ Richtig!';
    f.hidden = false;
    buzz(12);
    later(() => {
      f.hidden = true;
      if (current?.card === card) grade(g);
    }, AUTO_NEXT_MS);
  };

  function showSpoken(card: SessionCard, r: SpokenResult) {
    spoken = r;
    if (r.correct && r.exact && (r.level === 'green' || r.level === null)) return autoNext(card);
    reveal();
    setVerdict(!r.correct ? 'again' : r.exact ? 'good' : 'hard', r.note);
    $('override').hidden = false;
    $('heard').textContent = `Ich habe „${r.heard}“ verstanden.`;
    renderPronunciation(r);
    if (r.wantComment) showComment(card, r, 'answer');
    else $('comment').hidden = true;
    // Wrong: hear how it is said.
    if (!r.correct) void say(card.answer, card.answerLang, $('speak-answer'));
  }

  /** "Weiß ich nicht": show the answer, counts as not known. */
  const dunno = () => {
    if (!current) return;
    reveal();
    decided = 'again';
    const v = $('verdict');
    v.hidden = false;
    v.className = 'verdict again';
    v.textContent = 'Kein Problem – so heißt es:';
    cardEvent('answered');
    $('override').hidden = true;
    $('heard').textContent = '';
    $('pron').hidden = true;
    $('comment').hidden = true;
    void say(current.card.answer, current.card.answerLang, $('speak-answer'));
  };

  /** After the answer: say the foreign word or phrase again, as often as
   * wanted. Only the pronunciation is rated; the grade stays as it is and no
   * answer is logged. */
  const practice = async () => {
    if (!current || busy) return;
    if (recording) return recording.stop();
    const card = current.card;
    const out = $('practice-result');
    const btn = $('practice');
    let rec: Recording;
    try {
      rec = await startRecording(setLevel);
    } catch (e) {
      micFailed(e);
      return;
    }
    recording = rec;
    btn.textContent = '⏹️ Fertig? Tippen';
    out.hidden = false;
    out.textContent = 'Ich höre zu …';
    const clip = await rec.done;
    if (recording === rec) recording = null;
    if (!alive || current?.card !== card) return;
    btn.textContent = '🗣️ Nochmal sprechen';
    if (!clip) {
      out.textContent = 'Ich habe nichts gehört. Noch mal?';
      return;
    }
    busy = true;
    out.textContent = 'Ich höre mir das an … 👂';
    const r = await checkSpoken(card, clip.wav, 'foreign');
    busy = false;
    if (!alive || current?.card !== card) return;
    if (!r.ok) {
      out.textContent = r.error;
      return;
    }
    const res = r.result;
    if (!res.correct) out.textContent = `Ich habe „${res.heard}“ verstanden. Hör es dir noch mal an. 🔊`;
    else {
      const before = bestScore;
      renderPronunciation(res);
      const better = before !== null && !!res.pronunciation && res.pronunciation.score > before;
      out.textContent =
        res.level === 'green'
          ? better
            ? 'Super, viel besser! 🎉'
            : 'Super ausgesprochen! 🎉'
          : better
            ? 'Besser! Weiter so. 💪'
            : `Gut! Übe noch: ${res.weakWords.join(', ') || res.expected}`;
      if (res.level === 'green') buzz(12);
    }
    if (res.wantComment) showComment(card, res, 'foreign');
  };

  /** "Los geht's": the tap that may open the microphone (iOS needs a gesture). */
  const begin = async () => {
    if ($('intro').hidden) return;
    $('intro').hidden = true;
    $('stage').hidden = false;
    startedAt = Date.now();
    trackVisibility();
    if (oral) {
      if (!micSupported()) return blockMic('unsupported');
      try {
        await openMic();
      } catch (e) {
        return micFailed(e);
      }
    }
    if (alive) show();
  };

  const on = <K extends keyof HTMLElementEventMap>(id: string, type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
    const target = document.getElementById(id);
    target?.addEventListener(type, fn as EventListener);
    return () => target?.removeEventListener(type, fn as EventListener);
  };
  const offs = [
    on('start', 'click', () => void begin()),
    on('repeat-go', 'click', continueRepeat),
    on('skip', 'click', skip),
    on('record', 'click', () => void check()),
    on('dunno', 'click', dunno),
    on('practice', 'click', () => void practice()),
    on('speak-prompt', 'click', () => current && void say(current.card.prompt, current.card.promptLang, $('speak-prompt'))),
    on('speak-answer', 'click', () => current && void say(current.card.answer, current.card.answerLang, $('speak-answer'))),
    on('hear-right', 'click', () => current && void say(foreignOf(current.card).text, foreignOf(current.card).lang, $('hear-right'))),
    on('override', 'click', () => decided && setVerdict(decided === 'again' ? 'good' : 'again')),
    on('next', 'click', () => decided && grade(decided)),
    on('meet-next', 'click', meetDone),
    on('mc-next', 'click', () => {
      if (current?.card.mc) grade('again');
    }),
  ];
  // Ready: "Los geht's" can be tapped (disabled until the script runs). Oral needs the
  // speech recognition: without internet the round can't start (no fallback).
  const netHint = () => {
    const blocked = oral && !navigator.onLine;
    $('start').toggleAttribute('disabled', blocked);
    let hint = document.getElementById('no-net');
    if (blocked && !hint) {
      hint = el('p', 'big no-net', 'Mündlich geht nur mit Internet.');
      hint.id = 'no-net';
      Object.assign(hint.style, { textAlign: 'center', fontWeight: '700', fontSize: '1.3rem', margin: '0 0 0.6rem' });
      $('start').parentElement?.insertBefore(hint, $('start'));
    }
    if (hint) hint.hidden = !blocked;
  };
  netHint();
  const onKey = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) return;
    if (!$('intro').hidden) {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        void begin();
      }
      return;
    }
    if (!$('repeat-intro').hidden) {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        continueRepeat();
      }
      return;
    }
    if (!$('meet').hidden && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      meetDone();
      return;
    }
    if (!$('mc-wrong').hidden && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      grade('again');
      return;
    }
    if (!$('mc').hidden) {
      $('mc').querySelector<HTMLButtonElement>(`.choice[data-key="${e.key}"]`)?.click();
      return;
    }
    const asking = !$('ask').hidden;
    if (asking && !$('oral-ask').hidden && e.key === 'Enter') {
      e.preventDefault();
      void check();
    } else if (!asking && !$('oral-grade').hidden && e.key === 'Enter') {
      e.preventDefault();
      if (decided) grade(decided);
    }
  };
  const onOnline = () => {
    netHint();
    void flush();
  };
  // Hidden (app switch, screen off) releases the mic (recorder.ts). Back again,
  // the microphone is only opened after a tap ("Zuhören").
  const waitForTap = () => {
    recording = null;
    setListening(false);
    $('hint').hidden = false;
    $('hint').textContent = 'Tippe auf „Zuhören“, dann sag die Lösung. 🎤';
  };
  const onVisible = () => {
    if (visibleSince != null || visibleMs > 0) trackVisibility();
    if (document.visibilityState !== 'visible' || !cardOral || !current || $('ask').hidden || busy) return;
    waitForTap();
  };
  // A voice note in "Problem melden" took over the microphone (and cancelled
  // this card's recording). Listen again: right away if the stream is still
  // open or the sheet was closed by a tap (this handler runs inside that
  // gesture, so iOS lets us open the mic); otherwise after a tap on "Zuhören".
  const onReportClosed = (e: Event) => {
    const { micUsed, gesture } = (e as CustomEvent<ReportClosed>).detail;
    if (!micUsed || !alive || !cardOral || !current || $('ask').hidden || busy) return;
    if (micOpen() || gesture) void listen(current.card);
    else waitForTap();
  };
  document.addEventListener('keydown', onKey);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', netHint);
  document.addEventListener('visibilitychange', onVisible);
  document.addEventListener(REPORT_CLOSED_EVENT, onReportClosed);

  return () => {
    alive = false;
    cancelRecording();
    releaseMic();
    stopSpeaking();
    timers.forEach(clearTimeout);
    timers.clear();
    offs.forEach((off) => off());
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', netHint);
    document.removeEventListener('visibilitychange', onVisible);
    document.removeEventListener(REPORT_CLOSED_EVENT, onReportClosed);
  };
};
