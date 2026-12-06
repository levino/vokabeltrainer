import type { SessionCard } from '../lib/db';
import { matchScore, type Verdict, verdictOf } from '../lib/match';
import { languageName } from '../lib/langs';
import { reportRound } from './celebrate';

type Grade = 'again' | 'hard' | 'good';
interface Payload {
  kidId: string;
  kidName: string;
  mode: 'learn' | 'cram';
  cards: SessionCard[];
  home: string;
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

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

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

// ───────────────────────────── speech output / input ─────────────────────────────
const voiceLang = (code: string) =>
  ({ de: 'de-DE', en: 'en-GB', fr: 'fr-FR', es: 'es-ES', it: 'it-IT', la: 'it-IT', nl: 'nl-NL', pt: 'pt-PT', ru: 'ru-RU', pl: 'pl-PL', tr: 'tr-TR', zh: 'zh-CN', ja: 'ja-JP', el: 'el-GR', sv: 'sv-SE', da: 'da-DK' })[code] ??
  code;

const speak = (text: string, lang: string) => {
  if (!('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = voiceLang(lang);
  const voice = speechSynthesis.getVoices().find((v) => v.lang.replace('_', '-').startsWith(u.lang.slice(0, 2)));
  if (voice) u.voice = voice;
  u.rate = 0.9;
  speechSynthesis.speak(u);
};

// The Web Speech API is vendor-prefixed in Safari/Chrome and not in lib.dom.
const Recognition: any = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;

const listen = (lang: string): Promise<string[]> =>
  new Promise((resolve) => {
    const r = new Recognition();
    r.lang = voiceLang(lang);
    r.interimResults = false;
    r.maxAlternatives = 5;
    let got: string[] = [];
    r.onresult = (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => {
      got = Array.from(e.results[0]).map((a) => a.transcript);
    };
    r.onerror = () => resolve(got);
    r.onend = () => resolve(got);
    r.start();
  });

// ─────────────────────────────────── session ───────────────────────────────────
export const start = () => {
  const data = JSON.parse($('session-data').textContent ?? '{}') as Payload;
  const queue: QueueItem[] = data.cards.map((card) => ({ card, repeat: false }));
  const missed = new Set<string>();
  const total = queue.length;
  let finished = 0;
  let firstTryGood = 0;
  let current: QueueItem | null = null;
  let suggested: Verdict | null = null;
  void flush();

  if (!total) {
    $('empty').hidden = false;
    return;
  }
  $('stage').hidden = false;
  if (Recognition) $('mic').hidden = false;

  const show = () => {
    current = queue.shift() ?? null;
    if (!current) return done();
    const c = current.card;
    suggested = null;
    $('list-name').textContent = c.listName;
    $('new-badge').hidden = !c.isNew || current.repeat;
    $('cram-badge').hidden = !current.repeat;
    $('prompt-lang').textContent = languageName(c.promptLang);
    $('prompt').textContent = c.prompt;
    $('answer-lang').textContent = languageName(c.answerLang);
    $('answer').textContent = c.answer;
    $('example').textContent = c.example ?? '';
    $('example').hidden = !c.example;
    $('notes').textContent = c.notes ?? '';
    $('notes').hidden = !c.notes;
    $('heard').hidden = true;
    $('say-result').textContent = '';
    $('practice-say').hidden = !Recognition;
    $('ask').hidden = false;
    $('answer-box').hidden = true;
    $('listening').hidden = true;
    document.querySelectorAll('.grade').forEach((b) => b.classList.remove('suggested'));
    $('counter').textContent = `${finished} / ${total}`;
    $<HTMLSpanElement>('progress').style.width = `${(finished / total) * 100}%`;
    // New foreign words are read out once so the kid hears the pronunciation.
    if (c.isNew && c.direction === 'to_native') speak(c.prompt, c.promptLang);
  };

  const reveal = () => {
    if (!current) return;
    $('ask').hidden = true;
    $('answer-box').hidden = false;
    const c = current.card;
    if (c.direction === 'to_foreign') speak(c.answer, c.answerLang);
  };

  const grade = (g: Grade) => {
    if (!current) return;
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
    if (g !== 'good') missed.add(key);
    if (g === 'good' || (g === 'hard' && current.repeat)) {
      finished++;
      if (!missed.has(key)) firstTryGood++;
    } else {
      // Not known (or "fast" the first time): the card comes back a few cards later.
      queue.splice(Math.min(queue.length, g === 'again' ? 3 : 5), 0, { card: c, repeat: true });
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
    void reportRound({ kidId: data.kidId, home: data.home, mode: data.mode, cards: total, firstTryGood, mount: $('done') });
    if (data.mode === 'cram') {
      const btn = $('again-round');
      btn.hidden = false;
      btn.onclick = () => location.reload();
    }
  };

  const recognise = async (lang: string, expected: string, out: HTMLElement) => {
    out.hidden = false;
    out.className = 'heard';
    out.textContent = 'Ich höre zu …';
    const said = await listen(lang);
    if (!said.length) {
      out.textContent = 'Ich habe nichts verstanden. Noch mal?';
      return null;
    }
    const v = verdictOf(matchScore(said, expected));
    out.className = `heard ${v}`;
    out.textContent = `Ich habe „${said[0]}“ verstanden ${v === 'good' ? '– richtig! 🎉' : v === 'hard' ? '– fast!' : '– stimmt nicht ganz.'}`;
    return v;
  };

  $('reveal').onclick = reveal;
  $('speak-prompt').onclick = () => current && speak(current.card.prompt, current.card.promptLang);
  $('speak-answer').onclick = () => current && speak(current.card.answer, current.card.answerLang);
  $('mic').onclick = async () => {
    if (!current) return;
    const c = current.card;
    $('listening').hidden = false;
    $('mic').setAttribute('disabled', '');
    const said = await listen(c.answerLang);
    $('mic').removeAttribute('disabled');
    $('listening').hidden = true;
    reveal();
    const heard = $('heard');
    heard.hidden = false;
    if (!said.length) {
      heard.className = 'heard';
      heard.textContent = 'Ich habe nichts verstanden – vergleiche selbst.';
      return;
    }
    suggested = verdictOf(matchScore(said, c.answer));
    heard.className = `heard ${suggested}`;
    heard.textContent = `Du hast „${said[0]}“ gesagt.`;
    document.querySelector(`.grade.${suggested}`)?.classList.add('suggested');
  };
  // Pronunciation practice: say the foreign word, the recogniser judges it.
  $('say-foreign').onclick = async () => {
    if (!current) return;
    const c = current.card;
    const foreign = c.direction === 'to_native' ? c.prompt : c.answer;
    const lang = c.direction === 'to_native' ? c.promptLang : c.answerLang;
    speak(foreign, lang);
    await new Promise((r) => setTimeout(r, Math.min(3000, 700 + foreign.length * 90)));
    await recognise(lang, foreign, $('say-result'));
  };
  document.querySelectorAll<HTMLButtonElement>('.grade').forEach((b) => {
    b.onclick = () => grade(b.dataset.grade as Grade);
  });
  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    if (!$('ask').hidden && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      reveal();
    } else if (!$('answer-box').hidden && ['1', '2', '3'].includes(e.key)) {
      grade((['again', 'hard', 'good'] as const)[Number(e.key) - 1]);
    }
  });
  window.addEventListener('online', () => void flush());
  show();
};
