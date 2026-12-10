/** "Problem melden" sheet (src/components/ReportProblem.astro, which
 * documents the `vt:card` event contract). Sends to POST /api/reports; when
 * the network is down the report waits in its own localStorage outbox
 * (vt-report-outbox – the learning outbox vt-outbox is flushed to
 * /api/review and must not get other items) and is sent later. */

declare const __APP_BUILD__: string;

/** `detail` of the `vt:card` event (null = no card on screen). */
export interface CardContext {
  phase: 'shown' | 'revealed' | 'answered';
  kidId: string;
  vocabId: string;
  sessionId?: string;
  listId?: string | null;
  listName?: string;
  direction: 'to_native' | 'to_foreign';
  prompt: string;
  promptLang: string;
  answer: string;
  answerLang: string;
  style: 'mc' | 'oral' | 'written' | 'photo';
  /** Answer mode: learn | practice | exam. */
  mode?: string;
  serverVoices?: boolean;
  answerGiven?: string | null;
  grade?: 'again' | 'good' | null;
  autoGrade?: 'again' | 'good' | null;
  pronunciation?: { score: number } | null;
}

export const CARD_EVENT = 'vt:card';
const OUTBOX = 'vt-report-outbox';

export const appBuild = (): string => (typeof __APP_BUILD__ === 'string' ? __APP_BUILD__ : 'dev');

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
  context: opts.consent && opts.card ? { ...opts.card, pageUrl: opts.env.pageUrl, appBuild: appBuild(), userAgent: opts.env.userAgent, at: opts.env.at } : null,
});

// ─────────────────────────────────── outbox ───────────────────────────────────
type Report = Record<string, unknown>;
const loadOutbox = (): Report[] => {
  try {
    const box = JSON.parse(localStorage.getItem(OUTBOX) ?? '[]');
    return Array.isArray(box) ? box : [];
  } catch {
    return [];
  }
};
const saveOutbox = (box: Report[]) => {
  try {
    localStorage.setItem(OUTBOX, JSON.stringify(box));
    return true;
  } catch {
    return false;
  }
};

type SendResult = { ok: true } | { ok: false; retry: boolean; offline: boolean; error: string };

const post = async (report: Report): Promise<SendResult> => {
  const res = await fetch('/api/reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) }).catch(() => null);
  if (!res || res.status === 401) return { ok: false, retry: true, offline: true, error: 'Keine Verbindung.' };
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status >= 500) return { ok: false, retry: true, offline: false, error: body.error ?? 'Das hat gerade nicht geklappt, bitte später noch mal.' };
    return { ok: false, retry: false, offline: false, error: body.error ?? 'Das hat nicht geklappt.' };
  }
  return { ok: true };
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
      const r = await post(item);
      if (!r.ok && r.retry) return;
      // Sent, or refused for good (e.g. the kid was deleted): drop it.
      const now = loadOutbox();
      saveOutbox(now[0]?.id === item.id ? now.slice(1) : now);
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
  let sending = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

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

  const open = () => {
    ctx = card ? structuredClone(card) : null;
    clearTimeout(closeTimer);
    category = null;
    consent = null;
    sending = false;
    text.value = '';
    errorBox.hidden = true;
    main.hidden = false;
    thanks.hidden = true;
    update();
    sheet.showModal();
  };
  const closeSheet = () => {
    clearTimeout(closeTimer);
    if (sheet.open) sheet.close();
  };

  const finish = (msg: string) => {
    thanksText.textContent = msg;
    main.hidden = true;
    thanks.hidden = false;
    closeTimer = setTimeout(closeSheet, 2200);
  };

  const send = async () => {
    if (!category || sending) return;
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
    const r = await post(report);
    if (r.ok) return finish('Danke! Wir schauen uns das an. 💛');
    if (r.retry && saveOutbox([...loadOutbox(), report])) {
      return finish(
        r.offline
          ? 'Danke! Gerade keine Verbindung – ich schicke es, sobald das Internet wieder da ist. 📶'
          : 'Danke! Das Senden hat gerade nicht geklappt – ich probiere es später noch mal. 🔁',
      );
    }
    sending = false;
    errorBox.textContent = r.retry && r.offline ? 'Gerade keine Verbindung – versuch es bitte gleich noch mal.' : r.error;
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
  sendBtn.addEventListener('click', () => void send());
  $('report-cancel')!.addEventListener('click', closeSheet);
  // The learning screen listens for Space/Enter/1/2 on the document: typing here must not grade the card.
  sheet.addEventListener('keydown', (e) => e.stopPropagation());
  // Tap on the backdrop closes the sheet.
  sheet.addEventListener('click', (e) => {
    if (e.target !== sheet) return;
    const r = sheet.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeSheet();
  });

  void flushReports();
  const onOnline = () => void flushReports();
  window.addEventListener('online', onOnline);
  // Page left (ClientRouter, src/scripts/page.ts): drop the document/window listeners.
  return () => {
    document.removeEventListener(CARD_EVENT, onCard);
    window.removeEventListener('online', onOnline);
    closeSheet();
  };
};
