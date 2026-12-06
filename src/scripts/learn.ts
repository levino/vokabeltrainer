import type { SessionCard } from '../lib/db';
import { languageName } from '../lib/langs';
import type { SpokenVerdict } from '../lib/speech';
import { canSpeak, configureSpeech, speak, stopSpeaking } from './audio';
import { MicError, micSupported, type Recording, releaseMic, startRecording } from './recorder';
import { reportRound } from './celebrate';

/** The kid's answer is binary now: right (good) or wrong (again). "hard"
 * stays a valid Grade for stored data and old outbox entries. */
type Grade = 'again' | 'good';
type Style = 'written' | 'oral';
interface Payload {
  kidId: string;
  kidName: string;
  mode: 'learn' | 'cram';
  /** Chosen practice mode; null = the page shows the chooser (no script work). */
  style: Style | null;
  cards: SessionCard[];
  home: string;
  /** Azure TTS is set up; otherwise the browser's voice reads. */
  serverVoices: boolean;
  /** "Mündlich" was asked for but speech recognition is not set up here. */
  oralUnavailable: boolean;
}
interface QueueItem {
  card: SessionCard;
  /** First showing counts for the schedule; repeats are practice. */
  repeat: boolean;
}
interface Answer {
  kidId: string;
  vocabId: string;
  direction: string;
  grade: Grade;
  mode: 'learn' | 'practice';
  at: number;
}
type SpokenResult = SpokenVerdict & { expected: string; lang: string };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// ───────────── outbox: answers survive flaky Wi-Fi and page reloads ─────────────
const OUTBOX = 'vt-outbox';
const loadOutbox = (): Answer[] => {
  try {
    return JSON.parse(localStorage.getItem(OUTBOX) ?? '[]');
  } catch {
    return [];
  }
};
let flushing = false;
const flush = async () => {
  if (flushing) return;
  flushing = true;
  try {
    let box = loadOutbox();
    while (box.length) {
      const res = await fetch('/api/review', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(box[0]),
      }).catch(() => null);
      if (!res || res.status >= 500 || res.status === 401) {
        $('offline').hidden = false;
        setTimeout(() => void flush(), 5000);
        return;
      }
      box = loadOutbox().slice(1);
      localStorage.setItem(OUTBOX, JSON.stringify(box));
    }
    $('offline').hidden = true;
  } finally {
    flushing = false;
  }
};
const send = (a: Answer) => {
  localStorage.setItem(OUTBOX, JSON.stringify([...loadOutbox(), a]));
  void flush();
};

// ─────────────────────────────── spoken answers ───────────────────────────────

/** Sends a clip to /api/speech. `target` "foreign" = pronunciation practice
 * of the foreign word after revealing. */
const checkSpoken = async (card: SessionCard, wav: Blob, target: 'answer' | 'foreign') => {
  const q = new URLSearchParams({ vocab: card.vocabId, direction: card.direction, target });
  const res = await fetch(`/api/speech?${q}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav }).catch(() => null);
  if (!res) return { ok: false as const, status: 0, reason: 'offline', error: 'Keine Verbindung.' };
  const body = (await res.json().catch(() => ({}))) as Partial<SpokenResult> & { error?: string; reason?: string };
  if (!res.ok) return { ok: false as const, status: res.status, reason: body.reason ?? 'unavailable', error: body.error ?? 'Das hat nicht geklappt.' };
  return { ok: true as const, result: body as SpokenResult };
};

const askComment = async (card: SessionCard, r: SpokenResult, target: 'answer' | 'foreign'): Promise<string | null> => {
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
  const body = res?.ok ? ((await res.json().catch(() => ({}))) as { comment?: string | null }) : {};
  return body.comment ?? null;
};

const STAR = '⭐';
const renderPronunciation = (r: SpokenResult) => {
  const p = r.pronunciation;
  $('pron').hidden = !p;
  if (!p) return;
  $('pron-stars').textContent = STAR.repeat(Math.max(1, Math.min(5, Math.round(p.score / 20))));
  $('pron-score').textContent = `${p.score} von 100`;
  const words = $('pron-words');
  words.replaceChildren();
  for (const w of p.words) {
    if (w.error === 'Insertion' || w.error === 'Omission') continue;
    const cls = r.weakWords.includes(w.word) ? 'w bad' : w.accuracy < 80 ? 'w weak' : 'w';
    const chip = el('span', cls, w.word);
    chip.title = `${w.accuracy} von 100`;
    words.appendChild(chip);
  }
};

// ─────────────────────────────────── session ───────────────────────────────────
export const start = () => {
  const data = JSON.parse($('session-data').textContent ?? '{}') as Payload;
  if (!data.style) return; // the mode chooser is plain links
  configureSpeech({ serverVoices: data.serverVoices });
  const queue: QueueItem[] = data.cards.map((card) => ({ card, repeat: false }));
  const missed = new Set<string>();
  const total = queue.length;
  let finished = 0;
  let firstTryGood = 0;
  let current: QueueItem | null = null;
  /** Oral mode for the rest of the session (switches off if the mic or the service fails). */
  let oral = data.style === 'oral';
  /** This card is answered by speaking (its answer language can be recognised). */
  let cardOral = false;
  /** The grade the app decided for a spoken answer (the kid may flip it). */
  let decided: Grade | null = null;
  let recording: Recording | null = null;
  let busy = false;
  /** The recognised spoken answer of the current card (for "Problem melden"). */
  let spoken: SpokenResult | null = null;
  void flush();

  /** Tells the "Problem melden" button which card is on screen. Event
   * contract: src/components/ReportProblem.astro. */
  const cardEvent = (phase: 'shown' | 'revealed' | 'answered') => {
    const c = current?.card;
    const detail = c && {
      phase,
      kidId: data.kidId,
      vocabId: c.vocabId,
      listName: c.listName,
      direction: c.direction,
      prompt: c.prompt,
      promptLang: c.promptLang,
      answer: c.answer,
      answerLang: c.answerLang,
      style: cardOral ? 'oral' : 'written',
      mode: data.mode,
      serverVoices: data.serverVoices,
      answerGiven: spoken?.heard ?? null,
      grade: decided,
      autoGrade: spoken ? (spoken.correct ? 'good' : 'again') : null,
      pronunciation: spoken?.pronunciation ? { score: spoken.pronunciation.score, weakWords: spoken.weakWords } : null,
    };
    document.dispatchEvent(new CustomEvent('vt:card', { detail: detail ?? null }));
  };

  if (!total) {
    $('empty').hidden = false;
    return;
  }
  $('stage').hidden = false;

  const notice = (text: string | null) => {
    $('notice').textContent = text ?? '';
    $('notice').hidden = !text;
  };
  let sessionNotice: string | null = null;
  if (data.oralUnavailable) sessionNotice = 'Mündlich üben ist hier noch nicht eingerichtet – heute schriftlich. ✏️';
  if (oral && !micSupported()) {
    oral = false;
    sessionNotice = 'Dieses Gerät kann kein Mikrofon benutzen. Sag die Lösung laut und prüfe selbst. 👀';
  }

  const foreignOf = (c: SessionCard) =>
    c.direction === 'to_native' ? { text: c.prompt, lang: c.promptLang } : { text: c.answer, lang: c.answerLang };

  const show = () => {
    current = queue.shift() ?? null;
    spoken = null;
    if (!current) {
      cardEvent('shown');
      return done();
    }
    const c = current.card;
    decided = null;
    busy = false;
    cardOral = oral && canSpeak(c.answerLang);
    $('list-name').textContent = c.listName;
    $('new-badge').hidden = !c.isNew || current.repeat;
    $('cram-badge').hidden = !current.repeat;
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
    notice(
      sessionNotice ??
        (oral && !cardOral ? `${languageName(c.answerLang)} kann ich nicht verstehen – sag es laut und prüfe selbst. 👀` : null),
    );
    $('hint').textContent = cardOral
      ? `Sag die Lösung auf ${languageName(c.answerLang)}.`
      : oral
        ? 'Sag die Lösung laut.'
        : 'Schreib die Lösung auf deinen Zettel.';
    $('written-ask').hidden = cardOral;
    $('oral-ask').hidden = !cardOral;
    $('self-check').hidden = true;
    $('checking').hidden = true;
    $('hint').hidden = false;
    setRecordingUi(false);
    $('ask').hidden = false;
    $('answer-box').hidden = true;
    $('verdict').hidden = true;
    $('oral-result').hidden = true;
    $('comment').hidden = true;
    $('practice-result').hidden = true;
    $('pron').hidden = true;
    $('counter').textContent = `${finished} / ${total}`;
    $<HTMLSpanElement>('progress').style.width = `${(finished / total) * 100}%`;
    cardEvent('shown');
    // New foreign words are read out once so the kid hears the pronunciation.
    if (c.isNew && c.direction === 'to_native') void speak(c.prompt, c.promptLang);
  };

  /** Shows the answer. `spoken`: the oral result view (verdict, Weiter) instead of ❌/✅. */
  const reveal = (spoken = false) => {
    if (!current) return;
    stopRecording();
    $('ask').hidden = true;
    $('answer-box').hidden = false;
    $('written-grade').hidden = spoken;
    $('oral-grade').hidden = !spoken;
    $('oral-result').hidden = !spoken;
    const c = current.card;
    const f = foreignOf(c);
    $('hear-right').hidden = !canSpeak(c.answerLang);
    $('practice').hidden = !(oral && canSpeak(f.lang));
    $('practice').textContent = `🗣️ „${f.text}“ nachsprechen`;
    cardEvent('revealed');
  };

  const grade = (g: Grade) => {
    if (!current) return;
    stopSpeaking();
    const c = current.card;
    send({
      kidId: data.kidId,
      vocabId: c.vocabId,
      direction: c.direction,
      grade: g,
      mode: current.repeat || data.mode === 'cram' ? 'practice' : 'learn',
      at: Date.now(),
    });
    const key = `${c.vocabId}|${c.direction}`;
    if (g === 'again') {
      missed.add(key);
      // Not known: the card comes back a few cards later.
      queue.splice(Math.min(queue.length, 3), 0, { card: c, repeat: true });
    } else {
      finished++;
      if (!missed.has(key)) firstTryGood++;
    }
    show();
  };

  const done = () => {
    $('stage').hidden = true;
    $('done').hidden = false;
    $<HTMLSpanElement>('progress').style.width = '100%';
    $('counter').textContent = `${total} / ${total}`;
    $('done-title').textContent = `Super gemacht, ${data.kidName}!`;
    $('done-text').textContent = `${total} ${total === 1 ? 'Karte' : 'Karten'} geschafft, ${firstTryGood} davon gleich beim ersten Mal gewusst.`;
    releaseMic();
    void reportRound({ kidId: data.kidId, home: data.home, mode: data.mode, cards: total, firstTryGood, mount: $('done') });
    if (data.mode === 'cram') {
      const btn = $('again-round');
      btn.hidden = false;
      btn.onclick = () => location.reload();
    }
  };

  // ───────────── oral mode ─────────────
  function setRecordingUi(on: boolean) {
    $('record').classList.toggle('on', on);
    $('record-label').textContent = on ? 'Fertig? Tippen' : 'Antwort sagen';
    $('level').hidden = !on;
    $('dunno').hidden = on;
  }
  function stopRecording() {
    recording?.stop();
  }

  /** Records one clip; null if nothing was heard or the mic failed (handled here). */
  const record = async (onStart: () => void, onStop: () => void): Promise<Blob | null> => {
    stopSpeaking();
    try {
      recording = await startRecording((level) => {
        $<HTMLSpanElement>('level').firstElementChild!.setAttribute('style', `width:${Math.min(100, level * 600)}%`);
      });
    } catch (e) {
      micFailed(e);
      return null;
    }
    onStart();
    const clip = await recording.done;
    recording = null;
    onStop();
    return clip?.wav ?? null;
  };

  /** No microphone: the rest of the round is checked by the kid herself. */
  const micFailed = (e: unknown) => {
    oral = false;
    sessionNotice =
      e instanceof MicError && e.reason === 'denied'
        ? 'Ich darf das Mikrofon nicht benutzen. Erlaube es in den Einstellungen des Browsers – bis dahin: sag es laut und prüfe selbst. 👀'
        : 'Das Mikrofon geht gerade nicht. Sag die Lösung laut und prüfe selbst. 👀';
    notice(sessionNotice);
    if (!current || $('ask').hidden) return;
    cardOral = false;
    $('oral-ask').hidden = true;
    $('written-ask').hidden = false;
    $('hint').hidden = false;
    $('hint').textContent = 'Sag die Lösung laut.';
  };

  /** Recognition failed: try again, or check yourself. */
  const notUnderstood = (msg: string) => {
    $('checking').hidden = true;
    $('hint').hidden = false;
    $('hint').textContent = `${msg} Noch mal? 🎤`;
    $('self-check').hidden = false;
    busy = false;
  };

  const answerByVoice = async () => {
    if (!current || busy) return;
    if (recording) return stopRecording();
    const card = current.card;
    const wav = await record(
      () => setRecordingUi(true),
      () => setRecordingUi(false),
    );
    if (!wav) {
      if (oral && current?.card === card) notUnderstood('Ich habe nichts gehört.');
      return;
    }
    busy = true;
    $('hint').hidden = true;
    $('oral-ask').hidden = true;
    $('checking').hidden = false;
    const r = await checkSpoken(card, wav, 'answer');
    busy = false;
    if (current?.card !== card) return;
    $('oral-ask').hidden = false;
    if (!r.ok) {
      if (r.reason === 'nothing') return notUnderstood('Ich habe nichts verstanden.');
      // The service is down or not set up: check yourself (for the rest of the round if not set up).
      if (r.status === 503) oral = false;
      $('checking').hidden = true;
      notice(`${r.error} Prüf selbst. 👀`);
      return reveal(false);
    }
    showSpoken(card, r.result);
  };

  const setVerdict = (g: Grade) => {
    decided = g;
    const v = $('verdict');
    v.hidden = false;
    v.className = `verdict ${g}`;
    v.textContent = g === 'good' ? '✅ Richtig!' : '❌ Nicht ganz.';
    $('override').textContent = g === 'good' ? 'War doch falsch' : 'War doch richtig ✅';
    cardEvent('answered');
  };

  const showComment = (card: SessionCard, r: SpokenResult, target: 'answer' | 'foreign') => {
    const box = $('comment');
    box.hidden = false;
    box.textContent = '💬 …';
    void askComment(card, r, target).then((text) => {
      if (current?.card !== card) return;
      box.textContent = text ? `💬 ${text}` : '';
      box.hidden = !text;
    });
  };

  const showSpoken = (card: SessionCard, r: SpokenResult) => {
    spoken = r;
    reveal(true);
    setVerdict(r.correct ? 'good' : 'again');
    $('override').hidden = false;
    $('heard').textContent = `Ich habe „${r.heard}“ verstanden.`;
    renderPronunciation(r);
    if (r.wantComment) showComment(card, r, 'answer');
    else $('comment').hidden = true;
    // Wrong: hear how it is said.
    if (!r.correct) void speak(card.answer, card.answerLang);
  };

  /** "Weiß ich nicht": show the answer, counts as not known. */
  const dunno = () => {
    if (!current) return;
    reveal(true);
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
    void speak(current.card.answer, current.card.answerLang);
  };

  /** After revealing: say the foreign word again; only the pronunciation is rated. */
  const practice = async () => {
    if (!current || busy) return;
    if (recording) return stopRecording();
    const card = current.card;
    const out = $('practice-result');
    const btn = $('practice');
    const label = btn.textContent;
    const wav = await record(
      () => {
        btn.textContent = '⏹️ Fertig? Tippen';
        out.hidden = false;
        out.textContent = 'Ich höre zu …';
      },
      () => (btn.textContent = label),
    );
    if (!wav) {
      out.textContent = oral ? 'Ich habe nichts gehört. Noch mal?' : '';
      return;
    }
    busy = true;
    out.textContent = 'Ich höre mir das an … 👂';
    const r = await checkSpoken(card, wav, 'foreign');
    busy = false;
    if (current?.card !== card) return;
    if (!r.ok) {
      out.textContent = r.error;
      return;
    }
    const res = r.result;
    if (!res.correct) out.textContent = `Ich habe „${res.heard}“ verstanden. Hör es dir noch mal an. 🔊`;
    else if (res.pronunciationWeak) out.textContent = `Gut! Übe noch: ${res.weakWords.join(', ') || res.expected}`;
    else out.textContent = res.pronunciation ? 'Super ausgesprochen! 🎉' : 'Richtig gesagt! 🎉';
    if (res.correct) renderPronunciation(res);
    if (res.wantComment) showComment(card, res, 'foreign');
  };

  $('reveal').onclick = () => {
    reveal(false);
    const c = current?.card;
    if (c?.direction === 'to_foreign') void speak(c.answer, c.answerLang);
  };
  $('self-check').onclick = () => $('reveal').click();
  $('record').onclick = () => void answerByVoice();
  $('dunno').onclick = dunno;
  $('practice').onclick = () => void practice();
  $('speak-prompt').onclick = () => current && void speak(current.card.prompt, current.card.promptLang);
  $('speak-answer').onclick = () => current && void speak(current.card.answer, current.card.answerLang);
  $('hear-right').onclick = () => current && void speak(current.card.answer, current.card.answerLang);
  $('override').onclick = () => decided && setVerdict(decided === 'good' ? 'again' : 'good');
  $('next').onclick = () => decided && grade(decided);
  document.querySelectorAll<HTMLButtonElement>('.grade').forEach((b) => {
    b.onclick = () => grade(b.dataset.grade as Grade);
  });
  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    const asking = !$('ask').hidden;
    if (asking && !$('written-ask').hidden && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      $('reveal').click();
    } else if (!asking && !$('written-grade').hidden && ['1', '2'].includes(e.key)) {
      grade(e.key === '1' ? 'again' : 'good');
    } else if (!asking && !$('oral-grade').hidden && e.key === 'Enter') {
      e.preventDefault();
      if (decided) grade(decided);
    }
  });
  window.addEventListener('online', () => void flush());
  show();
};
