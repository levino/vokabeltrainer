import type { TestItem, TestResult, TestSource } from '../lib/db';
import type { Celebration } from '../lib/gamification/store';
import { celebrate } from './celebrate';
import { DEVICE_HELP, deviceProblem, deviceState } from './devices';
import { pendingPhotos, savePhoto, takePhotoFailure } from './offline';

type Grade = 'again' | 'hard' | 'good';
interface Payload {
  id: string;
  kidId: string;
  kidName: string;
  items: TestItem[];
  results: TestResult[] | null;
  source: TestSource | null;
  finished: boolean;
  score: number | null;
  home: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const BADGE: Record<Grade, string> = { good: '✅ richtig', hard: '🤏 fast richtig', again: '❌ falsch' };
const SECTIONS = ['write', 'reading', 'queued', 'error', 'review', 'done'];
const showOnly = (id: string) => {
  for (const s of SECTIONS) $(s).hidden = s !== id;
  scrollTo({ top: 0 });
};

/** Photo → JPEG of at most 1600 px on the long edge, as base64 (no prefix). */
const MAX_EDGE = 1600;
const toJpeg = async (file: File): Promise<string> => {
  let src: ImageBitmap | HTMLImageElement;
  try {
    src = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    src = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(src.width, src.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(src.width * scale);
  canvas.height = Math.round(src.height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
};

export const start = () => {
  const data = JSON.parse($('test-data').textContent ?? '{}') as Payload;
  const items = data.items;
  /** The app's grade per item (index = n - 1): richtig, fast richtig or falsch. No self-correction:
   * a misread sheet is photographed again. */
  let grades: Grade[] = [];
  let read: TestResult[] = [];

  const render = (readonly: boolean) => {
    const list = $('results');
    list.replaceChildren();
    items.forEach((it, i) => {
      const g = grades[i];
      const r = read.find((x) => x.n === it.n);
      const li = el('li', `res ${g ?? ''}`);
      li.dataset.n = String(it.n);
      li.appendChild(el('div', 'n', `${it.n}.`));
      const body = el('div');
      body.appendChild(el('div', 'prompt', it.prompt));
      const line = el('div', 'read');
      if (!r?.read) line.textContent = r?.legible === false ? 'Nicht lesbar' : 'Nichts geschrieben';
      else {
        line.appendChild(document.createTextNode(r.legible === false ? 'Schwer zu lesen: ' : 'Gelesen: '));
        line.appendChild(el('q', undefined, r.read));
      }
      body.appendChild(line);
      // Fast richtig or falsch: the correct spelling, and why.
      if (g !== 'good') {
        body.appendChild(el('div', 'fix', `Richtig: ${it.expected}`));
        if (r?.note) body.appendChild(el('div', 'note', r.note));
      }
      li.appendChild(body);
      const side = el('div', 'side');
      if (g) side.appendChild(el('span', 'badge', BADGE[g]));
      li.appendChild(side);
      list.appendChild(li);
    });
    $('finish').hidden = readonly;
    $('retake-review').hidden = readonly;
  };

  const showReview = () => {
    $('review-title').textContent = 'So habe ich es gelesen';
    $('review-hint').textContent = 'Habe ich etwas falsch gelesen? Dann mach ein neues, schärferes Foto.';
    $('finish-error').hidden = true;
    render(false);
    showOnly('review');
  };

  const fail = (msg: string, canRetake = true) => {
    $('error-text').textContent = msg;
    $('retake').hidden = !canRetake;
    showOnly('error');
  };

  const upload = async (file: File) => {
    showOnly('reading');
    let image: string;
    try {
      image = await toJpeg(file);
    } catch {
      return fail('Das Foto konnte ich nicht öffnen. Mach bitte noch eins.');
    }
    const res = navigator.onLine
      ? await fetch(`/api/tests/${data.id}/read`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ image, mediaType: 'image/jpeg' }),
        }).catch(() => null)
      : null;
    // Offline: the photo waits on the tablet and is read and finished on reconnect (offline.ts#flushPhotos).
    if (!res) return queue(image);
    const body = (await res.json().catch(() => ({}))) as { results?: TestResult[]; error?: string; final?: boolean };
    if (!res.ok || !body.results) {
      // Out of photos, but one was read: finish with that reading.
      if (body.final && read.length) {
        showReview();
        $('review-hint').textContent = body.error ?? '';
        $('retake-review').hidden = true;
        return;
      }
      return fail(body.error ?? 'Das hat gerade nicht geklappt, bitte später noch mal.', !body.final);
    }
    read = body.results;
    grades = items.map((it) => read.find((r) => r.n === it.n)?.auto ?? 'again');
    showReview();
  };

  const queue = async (image: string) => {
    try {
      // One photo per test waits (a new one replaces it).
      await savePhoto({ id: `test-${data.id}`, testId: data.id, kidId: data.kidId, lang: items[0]?.lang ?? null, image, at: Date.now() });
    } catch {
      return fail('Keine Verbindung, und speichern ging auch nicht. Versuch es gleich noch mal.');
    }
    showOnly('queued');
  };

  const finish = async () => {
    const btn = $('finish') as HTMLButtonElement;
    btn.disabled = true;
    const res = await fetch(`/api/tests/${data.id}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grades }),
    }).catch(() => null);
    const body = res
      ? ((await res.json().catch(() => ({}))) as { score?: number; total?: number; counted?: boolean; wrong?: string[]; error?: string; gamification?: Celebration | null })
      : {};
    if (!res?.ok || body.score === undefined) {
      $('finish-error').textContent = body.error ?? 'Speichern hat nicht geklappt. Tippe noch mal auf „Fertig“.';
      $('finish-error').hidden = false;
      btn.disabled = false;
      return;
    }
    done(body.score, body.total ?? items.length, body.counted ?? true);
    if (body.gamification) celebrate(body.gamification, data.home, $('done'));
  };

  const done = (score: number, total: number, counted: boolean) => {
    const close = grades.filter((g) => g === 'hard').length;
    const wrong = grades.filter((g) => g === 'again').length;
    $('score').textContent = `${score} von ${total} richtig`;
    const ratio = total ? score / total : 0;
    $('done-emoji').textContent = ratio === 1 && !close ? '🏆' : ratio >= 0.75 ? '🌟' : ratio >= 0.5 ? '👍' : '💪';
    $('done-text').textContent =
      (ratio === 1 && !close
        ? `Alles richtig, ${data.kidName}! Super!`
        : ratio >= 0.5
          ? `Gut gemacht, ${data.kidName}!`
          : `Nicht schlimm, ${data.kidName} – die Wörter kommen bald wieder.`) +
      (close ? ` ${close === 1 ? '1 Wort war' : `${close} Wörter waren`} fast richtig – achte auf die Schreibweise.` : '') +
      (counted ? '' : ' Weniger als die Hälfte war beantwortet – die Aufgabe bleibt offen.');
    // The words answered wrong: a short multiple-choice round right away (practice, not booked).
    $('practice-wrong').hidden = !wrong;
    $('practice-wrong').textContent = `${wrong === 1 ? 'Das falsche Wort' : `Die ${wrong} falschen Wörter`} gleich üben ▶`;
    showOnly('done');
  };

  $<HTMLInputElement>('photo').onchange = (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void upload(file);
  };
  $('finish').onclick = () => void finish();
  $('show-results').onclick = () => {
    $('review-title').textContent = 'Dein Ergebnis';
    $('review-hint').textContent = '';
    render(true);
    showOnly('review');
  };

  // A photo taken offline was sent meanwhile: show what the server made of it.
  const onSent = (e: Event) => {
    if ((e as CustomEvent<{ testId: string }>).detail?.testId === data.id) location.reload();
  };
  document.addEventListener('vt-photo-sent', onSent);

  if (data.finished) {
    read = data.results ?? [];
    grades = items.map((it) => read.find((r) => r.n === it.n)?.grade ?? 'again');
    done(data.score ?? 0, items.length, true);
  } else {
    if (data.results && data.source === 'photo') {
      // Photo already read (e.g. page reloaded before "Fertig").
      read = data.results;
      grades = items.map((it) => read.find((r) => r.n === it.n)?.auto ?? 'again');
      showReview();
    }
    // Sent later, but unreadable: say so (once) and ask for a new photo.
    const failed = takePhotoFailure(data.id);
    if (failed) fail(failed);
    void pendingPhotos().then((ps) => {
      if (ps.some((p) => p.testId === data.id)) showOnly('queued');
    });
    // No camera: no test here, with a hint how to allow it (the to-do stays open).
    void deviceState('camera').then((s) => {
      const problem = deviceProblem('camera', s);
      if (!problem) return;
      for (const l of document.querySelectorAll<HTMLElement>('label.photo')) l.classList.add('off');
      $<HTMLInputElement>('photo').disabled = true;
      $('camera-block').hidden = false;
      $('camera-block-text').textContent = problem;
      $('camera-help').textContent = s === 'denied' ? DEVICE_HELP.camera : '';
    });
  }
  return () => document.removeEventListener('vt-photo-sent', onSent);
};
