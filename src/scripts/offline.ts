// Offline mode in the browser (pure rules: src/lib/offline.ts).
// - Download: when the kid page is opened online, today's open to-dos are
//   loaded once (that makes their rounds and the written test on the server,
//   task_rounds / tests) – the service worker keeps the pages, and every clip
//   the rounds may read aloud goes into its audio cache. Oral rounds are left
//   out: they need the speech recognition („Mündlich geht nur mit Internet“).
// - Rounds: the progress of a to-do round is also kept here with every
//   answer (a cached page has the progress of the download), and a round
//   finished on this tablet is marked, so its cached page isn't played twice.
// - Photos of a written test taken offline wait in IndexedDB and are sent,
//   read and finished on reconnect (flushPhotos).
// Answers (vt-outbox, learn.ts) and finished rounds (vt-rounds, celebrate.ts)
// stay in localStorage; src/scripts/pwa.ts sends everything in this order:
// answers, rounds, photos.
import { mergeProgress, type Pending, photoOutcome, roundAudioUrls, type RoundProgress } from '../lib/offline';

const AUDIO_CACHE = 'vt-audio-v1'; // = src/pwa/sw.ts
const LOCAL = 'vt-local-rounds';
const FAILED = 'vt-photo-failed';
const PREFETCH = 'vt-prefetch';
/** Kid page opened again within this time: nothing is downloaded again. */
const PREFETCH_EVERY_MS = 15 * 60_000;
const KEEP_MS = 3 * 86_400_000;
export const SYNC_EVENT = 'vt-sync';

const readJson = <T>(key: string, fallback: T): T => {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T) ?? fallback;
  } catch {
    return fallback;
  }
};
/** Tells the sync status (Pwa.astro) that something waits or was sent. */
export const syncChanged = () => document.dispatchEvent(new Event(SYNC_EVENT));

export const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

// ─────────────────────────────── to-do rounds ───────────────────────────────
interface LocalRound {
  progress?: RoundProgress;
  /** The round was finished (or left at its end) on this tablet. */
  over?: boolean;
  at: number;
}
const loadLocal = () => {
  const all = readJson<Record<string, LocalRound>>(LOCAL, {});
  const now = Date.now();
  for (const [id, r] of Object.entries(all)) if (!(r.at > now - KEEP_MS)) delete all[id];
  return all;
};
const saveLocal = (id: string, r: Partial<LocalRound>) => {
  const all = loadLocal();
  all[id] = { ...all[id], ...r, at: Date.now() };
  localStorage.setItem(LOCAL, JSON.stringify(all));
};
export const saveLocalProgress = (roundId: string, progress: RoundProgress) => saveLocal(roundId, { progress });
export const markRoundOver = (roundId: string) => saveLocal(roundId, { over: true });
/** Where a round goes on (page or this tablet, whichever is further), and whether it is already over here. */
export const localRound = (roundId: string, server: RoundProgress | null) => {
  const r = loadLocal()[roundId];
  return { resume: mergeProgress(server, r?.progress), over: !!r?.over };
};

// ─────────────────────────────── photos (IndexedDB) ───────────────────────────────
export interface PendingPhoto {
  id: string;
  testId: string;
  kidId: string;
  lang: string | null;
  /** JPEG, base64 without prefix (as /api/tests/<id>/read takes it). */
  image: string;
  /** When the photo was taken: the test counts for that day. */
  at: number;
}
const db = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('vt-offline', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('photos', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
const tx = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) => {
  const d = await db();
  try {
    return await new Promise<T>((resolve, reject) => {
      const r = fn(d.transaction('photos', mode).objectStore('photos'));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  } finally {
    d.close();
  }
};
export const savePhoto = async (p: PendingPhoto) => {
  await tx('readwrite', (s) => s.put(p));
  void navigator.storage?.persist?.().catch(() => false);
  syncChanged();
};
export const pendingPhotos = async (): Promise<PendingPhoto[]> => {
  if (typeof indexedDB === 'undefined') return [];
  const all = await tx('readonly', (s) => s.getAll() as IDBRequest<PendingPhoto[]>).catch(() => [] as PendingPhoto[]);
  return all.sort((a, b) => a.at - b.at);
};
const deletePhoto = (id: string) => tx('readwrite', (s) => s.delete(id));

/** A photo sent later that could not be read: the test page shows it (once). */
export const takePhotoFailure = (testId: string): string | null => {
  const all = readJson<Record<string, string>>(FAILED, {});
  const msg = all[testId] ?? null;
  if (msg) {
    delete all[testId];
    localStorage.setItem(FAILED, JSON.stringify(all));
  }
  return msg;
};
const photoFailed = (testId: string, msg: string) =>
  localStorage.setItem(FAILED, JSON.stringify({ ...readJson<Record<string, string>>(FAILED, {}), [testId]: msg }));

const postJson = async (url: string, body: unknown) => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  const json = res ? ((await res.json().catch(() => ({}))) as { error?: string; final?: boolean }) : {};
  return { status: res?.status ?? 0, json };
};

let sendingPhotos = false;
/** Sends the photos taken offline, oldest first: read, then finished with
 * the app's grades (as „Fertig“ – there is no self-correction), counted for
 * the day the photo was taken. Stops at the first one that has to wait. */
export const flushPhotos = async () => {
  if (sendingPhotos || !navigator.onLine) return;
  sendingPhotos = true;
  try {
    for (const p of await pendingPhotos()) {
      const read = await postJson(`/api/tests/${encodeURIComponent(p.testId)}/read`, { image: p.image, mediaType: 'image/jpeg' });
      let outcome = photoOutcome(read.status);
      if (read.status === 200) {
        const fin = await postJson(`/api/tests/${encodeURIComponent(p.testId)}/finish`, { grades: [], at: p.at });
        outcome = photoOutcome(fin.status);
        if (outcome === 'failed') photoFailed(p.testId, fin.json.error ?? 'Das Speichern hat nicht geklappt. Mach bitte ein neues Foto.');
      } else if (outcome === 'failed') photoFailed(p.testId, read.json.error ?? 'Dein Foto konnte ich nicht lesen. Mach bitte ein neues.');
      if (outcome === 'retry') return;
      await deletePhoto(p.id);
      syncChanged();
      document.dispatchEvent(new CustomEvent('vt-photo-sent', { detail: { testId: p.testId } }));
    }
  } finally {
    sendingPhotos = false;
  }
};

// ─────────────────────────────── sync status ───────────────────────────────
export const pendingCounts = async (): Promise<Pending> => ({
  answers: readJson<unknown[]>('vt-outbox', []).length,
  rounds: readJson<unknown[]>('vt-rounds', []).length,
  photos: (await pendingPhotos()).length,
});

// ─────────────────────────────── download ───────────────────────────────
const fetchAudio = async (urls: string[]) => {
  const todo: string[] = [];
  for (const u of urls) if (!(await caches.match(u, { cacheName: AUDIO_CACHE }))) todo.push(u);
  // A few at a time (the service worker stores each one).
  const worker = async () => {
    for (let u = todo.shift(); u; u = todo.shift()) {
      const res = await fetch(u, { credentials: 'same-origin' }).catch(() => null);
      await res?.blob().catch(() => null);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
};

/** Loads one to-do page (the service worker keeps it) and the clips of its round. False: not reachable. */
const fetchTodo = async (href: string) => {
  const res = await fetch(href, { headers: { accept: 'text/html' }, credentials: 'same-origin' }).catch(() => null);
  if (!res?.ok || new URL(res.url).pathname === '/login') return false;
  const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
  const data = doc.getElementById('session-data')?.textContent;
  if (data) {
    const payload = JSON.parse(data) as { serverVoices?: boolean; cards?: Parameters<typeof roundAudioUrls>[0] };
    if (payload.serverVoices && payload.cards?.length) await fetchAudio(roundAudioUrls(payload.cards));
  }
  return true;
};

let downloading = false;
/** Kid page, online: downloads today's open to-dos (not oral). At most every
 * 15 minutes per kid and day. Shows „Für unterwegs geladen“ when done. */
export const downloadToday = async () => {
  const box = document.getElementById('todos');
  const kidId = box?.dataset.kid;
  if (!box || !kidId || downloading || !navigator.onLine || !navigator.serviceWorker?.controller || typeof caches === 'undefined') return;
  const links = [...box.querySelectorAll<HTMLAnchorElement>('li:not(.done) .todo-btn')].filter((a) => a.dataset.style !== 'oral');
  const day = box.dataset.day ?? '';
  const stamp = readJson<Record<string, { day: string; at: number; ok: boolean }>>(PREFETCH, {});
  const last = stamp[kidId];
  const ready = document.getElementById('offline-ready');
  if (last?.day === day && last.at > Date.now() - PREFETCH_EVERY_MS) {
    if (ready && last.ok && links.length) ready.hidden = false;
    return;
  }
  downloading = true;
  try {
    let ok = true;
    for (const a of links) ok = (await fetchTodo(a.href)) && ok;
    void navigator.storage?.persist?.().catch(() => false);
    localStorage.setItem(PREFETCH, JSON.stringify({ ...stamp, [kidId]: { day, at: Date.now(), ok } }));
    if (ready && ok && links.length && document.body.contains(ready)) ready.hidden = false;
  } finally {
    downloading = false;
  }
};

/** Kid page: what this tablet did but the server doesn't know yet – rounds
 * finished offline show as done, a test photo waiting as „wird korrigiert“;
 * offline the oral to-dos are switched off („Mündlich geht nur mit Internet“). */
export const showLocalState = async () => {
  const box = document.getElementById('todos');
  const kidId = box?.dataset.kid;
  if (!box || !kidId) return;
  const rounds = readJson<{ kidId: string; lang?: string | null; style?: string | null }[]>('vt-rounds', []).filter((r) => r.kidId === kidId);
  const photos = (await pendingPhotos()).filter((p) => p.kidId === kidId);
  for (const li of box.querySelectorAll<HTMLLIElement>('li[data-key]')) {
    const [lang, style] = (li.dataset.key ?? '').split(':');
    const a = li.querySelector<HTMLAnchorElement>('.todo-btn');
    const note = li.querySelector<HTMLElement>('.local');
    if (!a || !note || li.classList.contains('done')) continue;
    const roundDone = rounds.some((r) => r.style === style && (r.lang ?? '').split(',').includes(lang));
    const photo = style === 'written' && photos.some((p) => p.lang === lang);
    if (roundDone) {
      li.classList.replace('open', 'done');
      const check = li.querySelector('.check');
      if (check) check.textContent = '✅';
      note.textContent = 'Geschafft – wird übertragen, sobald du wieder online bist.';
      note.hidden = false;
    } else if (photo) {
      note.textContent = '📷 Foto gemacht – wird korrigiert, sobald du wieder online bist.';
      note.hidden = false;
    }
  }
  const offline = !navigator.onLine;
  for (const a of box.querySelectorAll<HTMLAnchorElement>('.todo-btn[data-style="oral"]')) {
    if (a.closest('li')?.classList.contains('done')) continue;
    a.classList.toggle('no-net', offline);
    if (offline) a.setAttribute('aria-disabled', 'true');
    else if (!a.classList.contains('off')) a.removeAttribute('aria-disabled');
    const note = a.querySelector<HTMLElement>('.local');
    if (note) {
      note.hidden = !offline;
      if (offline) note.textContent = 'Mündlich geht nur mit Internet.';
    }
  }
};
