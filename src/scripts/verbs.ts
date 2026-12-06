/**
 * Verben üben (experimentell): the round on src/pages/k/[kid]/verben.astro.
 * Tasks come from the server (src/lib/conjugation.ts#buildConjTasks):
 *  - intro: a new verb's table to copy onto paper (not graded),
 *  - table: write the whole table, reveal, tap the rows that were wrong, "Fertig",
 *  - single: write one form, reveal, ❌/✅.
 * Each answered form goes to /api/conj-review (with a small outbox for flaky
 * Wi-Fi). The round ends after all tasks or after the time cap (after the
 * current task). No points, no "Heute zu tun".
 */
import { type ConjTask, type ConjTaskForm, taskWeight } from '../lib/conjugation';
import { buzz } from './page';

type Task = ConjTask & { tenseName: string };
interface Data {
  kidId: string;
  tasks: Task[];
  total: number;
  timeMs: number;
}
interface Answer {
  kidId: string;
  vocabId: string;
  key: string;
  grade: 'good' | 'again';
  mode: 'learn' | 'extra';
  at: number;
}

const OUTBOX = 'vt-conj-outbox';
const loadBox = (): Answer[] => {
  try {
    return JSON.parse(localStorage.getItem(OUTBOX) ?? '[]');
  } catch {
    return [];
  }
};
const saveBox = (box: Answer[]) => {
  try {
    if (box.length) localStorage.setItem(OUTBOX, JSON.stringify(box));
    else localStorage.removeItem(OUTBOX);
  } catch {
    /* private mode */
  }
};
const post = (a: Answer) =>
  fetch('/api/conj-review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a), keepalive: true }).then((r) => {
    // 4xx (bad/forbidden) would never succeed: drop it; 5xx/network: keep.
    if (r.status >= 500) throw new Error(String(r.status));
  });

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const start = () => {
  const data = JSON.parse(document.getElementById('verbs-data')!.textContent!) as Data;
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const intro = $('v-intro');
  const stage = $('v-stage');
  const promptEl = $('v-prompt');
  const answerEl = $('v-answer');
  const hint = $('v-hint');
  const kind = $('v-kind');
  const reveal = $<HTMLButtonElement>('v-reveal');
  const copied = $<HTMLButtonElement>('v-copied');
  const finish = $<HTMLButtonElement>('v-finish');
  const grades = $('v-grades');
  const offline = $('v-offline');

  let flushing = false;
  const flush = async () => {
    if (flushing) return;
    flushing = true;
    try {
      let box = loadBox();
      while (box.length) {
        await post(box[0]);
        box = loadBox().slice(1);
        saveBox(box);
      }
      offline.hidden = true;
    } catch {
      offline.hidden = false;
    } finally {
      flushing = false;
    }
  };
  const send = (a: Answer) => {
    saveBox([...loadBox(), a]);
    void flush();
  };
  void flush();
  const onOnline = () => void flush();
  window.addEventListener('online', onOnline);

  let i = 0;
  let done = 0;
  let forms = 0;
  let good = 0;
  let startedAt = 0;
  let wrongRows = new Set<string>();

  const setProgress = () => {
    $('v-progress').style.width = `${data.total ? Math.round((done / data.total) * 100) : 100}%`;
    $('v-counter').textContent = `${Math.min(done, data.total)} / ${data.total}`;
  };
  const showOnly = (...els: HTMLElement[]) => {
    for (const el of [reveal, copied, finish, grades]) el.hidden = !els.includes(el);
  };
  const answerForm = (task: Task, f: ConjTaskForm, grade: 'good' | 'again') => {
    forms++;
    if (grade === 'good') good++;
    send({ kidId: data.kidId, vocabId: task.vocabId, key: f.key, grade, mode: f.mode, at: Date.now() });
  };
  const head = (task: Task) => `<div class="task-title">${esc(task.infinitive)} – ${esc(task.native)} · ${esc(task.tenseName)}</div>`;
  const table = (fs: ConjTaskForm[]) => `<ul class="ctable">${fs.map((f) => `<li>${esc(f.text)}</li>`).join('')}</ul>`;
  const notes = (fs: ConjTaskForm[]) => {
    const n = fs.filter((f) => f.notes).map((f) => `${esc(f.cue)}: ${esc(f.notes!)}`);
    return n.length ? `<div class="task-notes">${n.join(' · ')}</div>` : '';
  };

  const show = () => {
    const task = data.tasks[i];
    answerEl.hidden = true;
    answerEl.innerHTML = '';
    wrongRows = new Set();
    if (task.type === 'intro') {
      kind.textContent = 'Neu';
      promptEl.innerHTML = `${head(task)}<div class="task-main">Neu: ${esc(task.infinitive)}</div>${table(task.forms)}${notes(task.forms)}`;
      hint.textContent = 'Schreib die Tabelle sauber ab. Gleich kommt sie aus dem Kopf.';
      showOnly(copied);
    } else if (task.type === 'table') {
      kind.textContent = 'Tabelle';
      promptEl.innerHTML = `<div class="task-main">Konjugiere ${esc(task.infinitive)}</div><div class="task-sub">${esc(task.tenseName)} · ${task.forms.length} Formen</div>`;
      hint.textContent = 'Schreib alle Formen auf deinen Zettel.';
      showOnly(reveal);
    } else {
      kind.textContent = 'Einzelform';
      promptEl.innerHTML = `<div class="task-main">${esc(task.form.cue)} · ${esc(task.infinitive)}</div><div class="task-sub">${esc(task.tenseName)}</div>`;
      hint.textContent = 'Schreib die Form auf deinen Zettel.';
      showOnly(reveal);
    }
  };

  const next = () => {
    done += taskWeight(data.tasks[i]);
    i++;
    setProgress();
    if (i >= data.tasks.length || Date.now() - startedAt > data.timeMs) return end();
    show();
  };

  const end = () => {
    stage.hidden = true;
    $('v-done').hidden = false;
    $('v-done-text').textContent = forms ? `${good} von ${forms} Formen gewusst.` : 'Gut abgeschrieben!';
    buzz([20, 40, 20]);
    void flush();
  };

  reveal.addEventListener('click', () => {
    const task = data.tasks[i];
    buzz();
    answerEl.hidden = false;
    if (task.type === 'table') {
      answerEl.innerHTML = `${head(task)}<ul class="ctable">${task.forms
        .map((f) => `<li style="padding:0;border:0;background:none"><button type="button" class="rowbtn" aria-pressed="false" data-row="${esc(f.row)}"><span class="mark">✅</span>${esc(f.text)}</button></li>`)
        .join('')}</ul>${notes(task.forms)}`;
      hint.textContent = 'Tippe an, was falsch war.';
      showOnly(finish);
    } else if (task.type === 'single') {
      answerEl.innerHTML = `${head(task)}<div class="task-main">${esc(task.form.text)}</div>${notes([task.form])}`;
      hint.textContent = 'Stimmt es genau so, mit allen Buchstaben und Akzenten?';
      showOnly(grades);
    }
  });

  answerEl.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button.rowbtn');
    if (!b) return;
    const row = b.dataset.row!;
    const wrong = !wrongRows.has(row);
    if (wrong) wrongRows.add(row);
    else wrongRows.delete(row);
    b.setAttribute('aria-pressed', String(wrong));
    b.querySelector('.mark')!.textContent = wrong ? '❌' : '✅';
    buzz();
  });

  finish.addEventListener('click', () => {
    const task = data.tasks[i];
    if (task.type !== 'table') return;
    for (const f of task.forms) answerForm(task, f, wrongRows.has(f.row) ? 'again' : 'good');
    next();
  });

  copied.addEventListener('click', () => next());

  grades.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-grade]');
    const task = data.tasks[i];
    if (!b || task.type !== 'single') return;
    answerForm(task, task.form, b.dataset.grade === 'good' ? 'good' : 'again');
    next();
  });

  const startBtn = document.getElementById('v-start') as HTMLButtonElement | null;
  if (startBtn) {
    startBtn.disabled = false;
    startBtn.addEventListener('click', () => {
      startedAt = Date.now();
      intro.hidden = true;
      stage.hidden = false;
      setProgress();
      show();
    });
  }

  return () => window.removeEventListener('online', onOnline);
};
