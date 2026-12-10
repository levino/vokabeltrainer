import { clipLabel, parseClipPath, voiceFor } from '../lib/voices';
import { MicError, micOpen, micSupported, type Recording, releaseMic, startRecording } from './recorder';

/** "Problem melden" sheet (src/components/ReportProblem.astro, which
 * documents the `vt:card` event contract). Sends to POST /api/reports; when
 * the network is down the report waits in its own localStorage outbox
 * (vt-report-outbox – the learning outbox vt-outbox is flushed to
 * /api/review and must not get other items) and is sent later. */

declare const __APP_BUILD__: string;

export interface CardClip {
  side: 'prompt' | 'answer';
  text: string;
  lang: string;
  /** The clip URL the card played (/api/audio/<vocabId>/<side>?v=… or
   * /api/audio/d/<distractorId>?v=…), null if it had none. Older reports: /api/audio/<lang>/<text>. */
  url: string | null;
  /** Which card text the clip reads: "<vocabId>/foreign", "<vocabId>/native" or "d/<distractorId>". */
  stored?: string | null;
  voice: string | null;
  /** Always 'azure' now; 'browser' only in reports from before the browser voice was removed. */
  engine: 'azure' | 'browser';
}

/** `detail` of the `vt:card` event (null = no card on screen). */
export interface CardContext {
  phase: 'shown' | 'revealed' | 'answered';
  kidId: string;
  vocabId: string;
  listId?: string | null;
  listName?: string;
  direction: 'to_native' | 'to_foreign';
  prompt: string;
  promptLang: string;
  answer: string;
  answerLang: string;
  style: 'written' | 'oral' | 'photo';
  /** Answer mode: learn | practice | extra | exam (formerly cram). */
  mode?: string;
  serverVoices?: boolean;
  /** The card's clip URLs from the server (speech-texts.ts#withAudio). */
  audio?: { prompt: string | null; answer: string | null } | null;
  clips?: CardClip[];
  answerGiven?: string | null;
  grade?: 'again' | 'good' | null;
  autoGrade?: 'again' | 'good' | null;
  pronunciation?: { score: number; weakWords: string[] } | null;
}

export const CARD_EVENT = 'vt:card';
/** Fired on the document when the sheet closes (see ReportProblem.astro). */
export const REPORT_CLOSED_EVENT = 'vt:report-closed';
/** `detail` of the `vt:report-closed` event. */
export interface ReportClosed {
  /** The sheet recorded a voice note: a recording of the page was cancelled
   * and the microphone may have been released (micOpen() tells). */
  micUsed: boolean;
  /** Closed by a tap (Abbrechen / backdrop): the listener runs inside the
   * user gesture and may open the microphone again (iOS Safari needs that). */
  gesture: boolean;
}
const OUTBOX = 'vt-report-outbox';
/** A voice note may be longer than a one-word answer. */
const VOICE_LIMITS = { maxMs: 30_000, pauseMs: 3500, noSpeechMs: 8000 };

interface QueuedReport {
  report: Record<string, unknown>;
  /** base64 WAV */
  audio?: string;
}

export const appBuild = (): string => (typeof __APP_BUILD__ === 'string' ? __APP_BUILD__ : 'dev');

/** The read-aloud clips of a card: the URL (from the server) and Azure voice the learning screen plays. */
export const clipsOf = (c: CardContext): CardClip[] =>
  c.clips ??
  (['prompt', 'answer'] as const).flatMap((side) => {
    const text = side === 'prompt' ? c.prompt : c.answer;
    const lang = side === 'prompt' ? c.promptLang : c.answerLang;
    const url = (side === 'prompt' ? c.audio?.prompt : c.audio?.answer) ?? null;
    const v = voiceFor(lang);
    if (!v || !text?.trim() || c.serverVoices === false || url === '') return [];
    const ref = url ? parseClipPath(new URL(url, 'https://x').pathname) : null;
    return [{ side, text, lang, url, stored: ref ? clipLabel(ref) : null, voice: v.voice, engine: 'azure' } as CardClip];
  });

/** What goes to the server: the card context only with consent; kidId always. */
export const buildReport = (opts: {
  id: string;
  card: CardContext | null;
  kidId: string;
  category: string;
  text: string;
  consent: boolean;
  env: { pageUrl: string; userAgent: string; at: number };
}): Record<string, unknown> => ({
  id: opts.id,
  kidId: opts.kidId,
  category: opts.category,
  text: opts.text.trim() || null,
  consent: opts.consent,
  at: opts.env.at,
  context:
    opts.consent && opts.card
      ? { ...opts.card, clips: clipsOf(opts.card), pageUrl: opts.env.pageUrl, appBuild: appBuild(), userAgent: opts.env.userAgent, at: opts.env.at }
      : null,
});

// ─────────────────────────────────── outbox ───────────────────────────────────
const loadOutbox = (): QueuedReport[] => {
  try {
    const box = JSON.parse(localStorage.getItem(OUTBOX) ?? '[]');
    return Array.isArray(box) ? box : [];
  } catch {
    return [];
  }
};
const saveOutbox = (box: QueuedReport[]) => {
  try {
    localStorage.setItem(OUTBOX, JSON.stringify(box));
    return true;
  } catch {
    return false; // quota: a voice note can be large
  }
};

const toBase64 = async (blob: Blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (b64: string) => new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'audio/wav' });

type SendResult = { ok: true } | { ok: false; retry: boolean; offline: boolean; error: string };

const post = async (report: Record<string, unknown>, audio: Blob | null): Promise<SendResult> => {
  const form = new FormData();
  form.append('report', JSON.stringify(report));
  if (audio) form.append('audio', audio, 'voice.wav');
  const res = await fetch('/api/reports', { method: 'POST', body: form }).catch(() => null);
  if (!res || res.status === 401) return { ok: false, retry: true, offline: true, error: 'Keine Verbindung.' };
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    // 5xx: a service failed (503 from src/lib/reports.ts) – kept and sent again later.
    if (res.status >= 500) return { ok: false, retry: true, offline: false, error: body.error ?? 'Das hat gerade nicht geklappt, bitte später noch mal.' };
    return { ok: false, retry: false, offline: false, error: body.error ?? 'Das hat nicht geklappt.' };
  }
  return { ok: true };
};

/** Too big for localStorage (a long voice note): the sheet stays open, nothing is dropped. */
export const TOO_BIG = 'Die Meldung ist zu groß. Bitte kürzer sprechen.';

/** Keeps the report for later. 'too-big': it does not fit into localStorage;
 *  it is never stored without its voice note. */
const enqueue = async (report: Record<string, unknown>, audio: Blob | null): Promise<'saved' | 'too-big' | 'failed'> => {
  const item: QueuedReport = { report };
  if (audio) item.audio = await toBase64(audio);
  if (saveOutbox([...loadOutbox(), item])) return 'saved';
  return audio ? 'too-big' : 'failed';
};

let flushing = false;
export const flushReports = async () => {
  if (flushing) return;
  flushing = true;
  try {
    for (;;) {
      const box = loadOutbox();
      if (!box.length) return;
      const item = box[0];
      const r = await post(item.report, item.audio ? fromBase64(item.audio) : null);
      if (!r.ok && r.retry) return;
      // Sent, or refused for good (e.g. the kid was deleted): drop it.
      const now = loadOutbox();
      saveOutbox(now[0]?.report?.id === item.report.id ? now.slice(1) : now);
    }
  } finally {
    flushing = false;
  }
};

// ─────────────────────────────────── sheet ───────────────────────────────────
export const setupReport = () => {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const openBtn = $('report-open');
  const sheet = $<HTMLDialogElement>('report-sheet');
  if (!openBtn || !sheet) return;
  const main = $('report-main')!;
  const thanks = $('report-thanks')!;
  const thanksText = $('report-thanks-text')!;
  const mic = $('report-mic')!;
  const micLabel = $('report-mic-label')!;
  const level = $('report-level')!;
  const voiceState = $('report-voice-state')!;
  const text = $<HTMLTextAreaElement>('report-text')!;
  const consentBox = $('report-consent')!;
  const errorBox = $('report-error')!;
  const sendBtn = $<HTMLButtonElement>('report-send')!;
  const cats = [...sheet.querySelectorAll<HTMLButtonElement>('.rs-cat')];
  const yesNo = [...sheet.querySelectorAll<HTMLButtonElement>('[data-consent]')];

  let card: CardContext | null = null;
  /** Snapshot taken when the sheet opens (the card may change behind it). */
  let ctx: CardContext | null = null;
  let category: string | null = null;
  let consent: boolean | null = null;
  let voice: Blob | null = null;
  let recording: Recording | null = null;
  let sending = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  /** A voice note was started while the sheet was open. */
  let micUsed = false;
  /** The microphone was already open (oral round) before the voice note: keep it open. */
  let micWasOpen = false;
  /** The close has been handled (cleanup + event) since the sheet opened. */
  let closed = true;

  const onCard = (e: Event) => {
    card = (e as CustomEvent<CardContext | null>).detail ?? null;
    openBtn.hidden = !card;
  };
  document.addEventListener(CARD_EVENT, onCard);

  const kidFromUrl = () => /^\/k\/([^/]+)/.exec(location.pathname)?.[1] ?? '';

  const update = () => {
    cats.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.cat === category)));
    yesNo.forEach((b) => b.setAttribute('aria-pressed', String(consent === (b.dataset.consent === 'yes'))));
    consentBox.hidden = !ctx;
    sendBtn.disabled = sending || !category || (!!ctx && consent === null);
  };

  const setRecordingUi = (on: boolean) => {
    mic.classList.toggle('on', on);
    micLabel.textContent = on ? 'Fertig? Tippen' : voice ? 'Neu aufnehmen' : 'Erzähl es mir';
    level.hidden = !on;
  };
  const say = (msg: string | null) => {
    voiceState.textContent = msg ?? '';
    voiceState.hidden = !msg;
  };

  const reset = () => {
    category = null;
    consent = null;
    voice = null;
    sending = false;
    text.value = '';
    errorBox.hidden = true;
    main.hidden = false;
    thanks.hidden = true;
    say(null);
    setRecordingUi(false);
    $('report-voice')!.hidden = !micSupported();
    update();
  };

  const open = () => {
    ctx = card ? structuredClone(card) : null;
    clearTimeout(closeTimer);
    reset();
    micUsed = false;
    closed = false;
    sheet.showModal();
  };

  /** Runs once per close, synchronously inside the tap if there was one, so a
   * learning round can open the microphone again in the same user gesture. */
  const onClosed = (gesture: boolean) => {
    if (closed) return;
    closed = true;
    recording?.stop();
    recording = null;
    clearTimeout(closeTimer);
    // Only give the mic back if the voice note opened it; an oral round keeps its stream.
    if (micUsed && !micWasOpen) releaseMic();
    document.dispatchEvent(new CustomEvent<ReportClosed>(REPORT_CLOSED_EVENT, { detail: { micUsed, gesture } }));
  };
  const closeSheet = (gesture: boolean) => {
    if (!sheet.open) return;
    onClosed(gesture);
    sheet.close();
  };

  const toggleRecording = async () => {
    if (recording) return recording.stop();
    errorBox.hidden = true;
    let rec: Recording;
    if (!micUsed) micWasOpen = micOpen();
    micUsed = true;
    try {
      rec = await startRecording((l) => level.firstElementChild?.setAttribute('style', `width:${Math.min(100, l * 600)}%`), VOICE_LIMITS);
    } catch (e) {
      say(
        e instanceof MicError && e.reason === 'denied'
          ? 'Ich darf das Mikrofon nicht benutzen – schreib es einfach auf. ✏️'
          : 'Das Mikrofon geht gerade nicht – schreib es einfach auf. ✏️',
      );
      return;
    }
    recording = rec;
    setRecordingUi(true);
    say('Ich höre zu … erzähl, was los ist. 👂');
    const clip = await rec.done;
    if (recording !== rec) return; // sheet closed meanwhile
    recording = null;
    if (clip) voice = clip.wav;
    setRecordingUi(false);
    say(
      clip
        ? `✅ Sprachnachricht aufgenommen (${Math.max(1, Math.round(clip.ms / 1000))} s). Tippe aufs Mikrofon, um sie neu aufzunehmen.`
        : voice
          ? 'Ich habe nichts gehört – deine erste Aufnahme ist noch da.'
          : 'Ich habe nichts gehört. Versuch es noch mal. 🎙️',
    );
  };

  const finish = (msg: string) => {
    thanksText.textContent = msg;
    main.hidden = true;
    thanks.hidden = false;
    closeTimer = setTimeout(() => closeSheet(false), 2200);
  };

  const send = async () => {
    if (!category || sending) return;
    if (recording) {
      const rec = recording;
      rec.stop();
      const clip = await rec.done;
      recording = null;
      if (clip) voice = clip.wav;
      setRecordingUi(false);
    }
    sending = true;
    update();
    errorBox.hidden = true;
    const report = buildReport({
      id: crypto.randomUUID(),
      card: ctx,
      kidId: ctx?.kidId ?? kidFromUrl(),
      category,
      text: text.value,
      consent: consent === true,
      env: { pageUrl: location.href, userAgent: navigator.userAgent, at: Date.now() },
    });
    const r = await post(report, voice);
    if (r.ok) return finish('Danke! Wir schauen uns das an. 💛');
    const kept = r.retry ? await enqueue(report, voice) : 'failed';
    if (kept === 'saved') {
      return finish(
        r.offline
          ? 'Danke! Gerade keine Verbindung – ich schicke es, sobald das Internet wieder da ist. 📶'
          : 'Danke! Das Senden hat gerade nicht geklappt – ich probiere es später noch mal. 🔁',
      );
    }
    sending = false;
    errorBox.textContent = kept === 'too-big' ? TOO_BIG : r.retry ? (r.offline ? 'Gerade keine Verbindung – versuch es bitte gleich noch mal.' : r.error) : r.error;
    errorBox.hidden = false;
    update();
  };

  openBtn.addEventListener('click', open);
  cats.forEach((b) =>
    b.addEventListener('click', () => {
      category = b.dataset.cat ?? null;
      update();
    }),
  );
  yesNo.forEach((b) =>
    b.addEventListener('click', () => {
      consent = b.dataset.consent === 'yes';
      update();
    }),
  );
  mic.addEventListener('click', () => void toggleRecording());
  sendBtn.addEventListener('click', () => void send());
  $('report-cancel')!.addEventListener('click', () => closeSheet(true));
  // Any other close (Escape, page left): no user gesture to rely on.
  sheet.addEventListener('close', () => onClosed(false));
  // The learning screen listens for Space/Enter/1/2 on the document: typing here must not grade the card.
  sheet.addEventListener('keydown', (e) => e.stopPropagation());
  // Tap on the backdrop closes the sheet.
  sheet.addEventListener('click', (e) => {
    if (e.target !== sheet) return;
    const r = sheet.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeSheet(true);
  });

  void flushReports();
  const onOnline = () => void flushReports();
  window.addEventListener('online', onOnline);
  // Page left (ClientRouter, src/scripts/page.ts): drop the document/window listeners.
  return () => {
    document.removeEventListener(CARD_EVENT, onCard);
    window.removeEventListener('online', onOnline);
    closeSheet(false);
  };
};
