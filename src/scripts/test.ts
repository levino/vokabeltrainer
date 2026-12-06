import type { TestItem, TestResult, TestSource } from '../lib/db';
import type { Celebration } from '../lib/gamification/store';
import { celebrate } from './celebrate';

type Grade = 'again' | 'hard' | 'good';
interface Payload {
  id: string;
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
const BADGE: Record<Grade, string> = { good: '✅ richtig', hard: '🤔 fast', again: '❌ falsch' };
const SECTIONS = ['write', 'reading', 'error', 'review', 'done'];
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
  let source: TestSource = 'photo';
  /** Final grade per item (index = n - 1); null = not graded yet (self-correction).
   * good or again; "hard" only in tests finished before it was dropped. */
  let grades: (Grade | null)[] = [];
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
      if (source === 'photo' && r) {
        const line = el('div', 'read');
        if (!r.read) line.textContent = r.legible === false ? 'Nicht lesbar' : 'Nichts geschrieben';
        else {
          line.appendChild(document.createTextNode(r.legible === false ? 'Schwer zu lesen: ' : 'Gelesen: '));
          line.appendChild(el('q', undefined, r.read));
        }
        body.appendChild(line);
        // Wrong, overruled, or right with a small slip: show the correct spelling.
        if (g !== 'good' || r.auto !== 'good' || r.exact === false) body.appendChild(el('div', 'fix', `Richtig: ${it.expected}`));
      } else {
        body.appendChild(el('div', 'fix', `Lösung: ${it.expected}`));
      }
      li.appendChild(body);
      const side = el('div', 'side');
      if (source === 'photo' || readonly) {
        if (g) side.appendChild(el('span', 'badge', BADGE[g]));
        if (!readonly && g) {
          const set = (to: Grade, label: string) => {
            const b = el('button', 'btn-ghost override', label);
            b.type = 'button';
            b.onclick = () => {
              grades[i] = to;
              render(false);
            };
            side.appendChild(b);
          };
          if (g !== 'good') set('good', 'war doch richtig');
          if (g !== 'again') set('again', 'doch falsch');
        }
      } else {
        // Self-correction: right or wrong.
        const btns = el('div', 'grade-btns');
        for (const [grade, label, title] of [
          ['again', '❌', 'Falsch'],
          ['good', '✅', 'Richtig'],
        ] as const) {
          const b = el('button', `${grade}${g === grade ? ' on' : ''}`, label);
          b.type = 'button';
          b.title = title;
          b.setAttribute('aria-label', title);
          b.dataset.grade = grade;
          b.onclick = () => {
            grades[i] = grade;
            render(false);
          };
          btns.appendChild(b);
        }
        side.appendChild(btns);
      }
      li.appendChild(side);
      list.appendChild(li);
    });
    ($('finish') as HTMLButtonElement).disabled = grades.some((g) => !g);
    $('finish').hidden = readonly;
  };

  const showReview = () => {
    $('review-title').textContent = source === 'photo' ? 'So habe ich es gelesen' : 'Selbst korrigieren';
    $('review-hint').textContent =
      source === 'photo'
        ? 'Habe ich etwas falsch gelesen? Dann tippe auf „war doch richtig“ oder „doch falsch“.'
        : 'Vergleiche mit deinem Zettel und tippe bei jeder Antwort: ❌ falsch oder ✅ richtig.';
    $('finish-error').hidden = true;
    render(false);
    showOnly('review');
  };

  const selfCorrect = () => {
    source = 'self';
    grades = items.map(() => null);
    showReview();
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
    const res = await fetch(`/api/tests/${data.id}/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ image, mediaType: 'image/jpeg' }),
    }).catch(() => null);
    if (!res) return fail('Keine Verbindung. Versuch es gleich noch mal.');
    const body = (await res.json().catch(() => ({}))) as { results?: TestResult[]; error?: string; final?: boolean };
    if (!res.ok || !body.results) return fail(body.error ?? 'Das Lesen hat nicht geklappt. Versuch es noch mal.', !body.final);
    source = 'photo';
    read = body.results;
    grades = read.map((r) => r.grade);
    showReview();
  };

  const finish = async () => {
    const btn = $('finish') as HTMLButtonElement;
    btn.disabled = true;
    const res = await fetch(`/api/tests/${data.id}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grades, source }),
    }).catch(() => null);
    const body = res
      ? ((await res.json().catch(() => ({}))) as { score?: number; total?: number; error?: string; gamification?: Celebration | null })
      : {};
    if (!res?.ok || body.score === undefined) {
      $('finish-error').textContent = body.error ?? 'Speichern hat nicht geklappt. Tippe noch mal auf „Fertig“.';
      $('finish-error').hidden = false;
      btn.disabled = false;
      return;
    }
    done(body.score, body.total ?? items.length);
    if (body.gamification) celebrate(body.gamification, data.home, $('done'));
  };

  const done = (score: number, total: number) => {
    $('score').textContent = `${score} von ${total} richtig`;
    const ratio = total ? score / total : 0;
    $('done-emoji').textContent = ratio === 1 ? '🏆' : ratio >= 0.75 ? '🌟' : ratio >= 0.5 ? '👍' : '💪';
    $('done-text').textContent =
      (ratio === 1
        ? `Alles richtig, ${data.kidName}! Super!`
        : ratio >= 0.5
          ? `Gut gemacht, ${data.kidName}!`
          : `Nicht schlimm, ${data.kidName} – die Wörter kommen beim Lernen bald wieder.`);
    showOnly('done');
  };

  $<HTMLInputElement>('photo').onchange = (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void upload(file);
  };
  document.querySelectorAll<HTMLButtonElement>('.self-btn').forEach((b) => (b.onclick = selfCorrect));
  $('finish').onclick = () => void finish();
  $('show-results').onclick = () => {
    $('review-title').textContent = 'Dein Ergebnis';
    $('review-hint').textContent = '';
    render(true);
    showOnly('review');
  };

  if (data.finished) {
    source = data.source ?? 'self';
    read = data.results ?? [];
    grades = items.map((it) => read.find((r) => r.n === it.n)?.grade ?? 'again');
    done(data.score ?? 0, items.length);
  } else if (data.results && data.source === 'photo') {
    // Photo already read (e.g. page reloaded before "Fertig").
    read = data.results;
    grades = read.map((r) => r.grade);
    showReview();
  }
};
