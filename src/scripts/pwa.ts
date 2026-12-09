// PWA client: service worker registration + update banner, install button /
// iOS hint, and flushing the learning outbox (then the finished rounds booked
// offline) on pages other than the learning screen (src/scripts/learn.ts
// flushes it there itself).
import { flushPendingRounds } from './celebrate';

const $ = (id: string) => document.getElementById(id);

// ─────────────────────────── service worker + updates ───────────────────────────
const registerSw = async () => {
  if (!('serviceWorker' in navigator)) return;
  const container = navigator.serviceWorker;
  let reg: ServiceWorkerRegistration;
  try {
    reg = await container.register('/sw.js', { scope: '/' });
  } catch {
    return;
  }
  // Logged out / session gone: cached family pages must not survive.
  if (location.pathname === '/login') container.controller?.postMessage({ type: 'CLEAR_PAGES' });

  let requested = false;
  const offerUpdate = (worker: ServiceWorker) => {
    const banner = $('pwa-update');
    const btn = $('pwa-update-btn');
    if (!banner || !btn) return;
    banner.hidden = false;
    btn.onclick = () => {
      requested = true;
      btn.setAttribute('disabled', '');
      worker.postMessage({ type: 'SKIP_WAITING' });
    };
  };
  if (reg.waiting && container.controller) offerUpdate(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    w?.addEventListener('statechange', () => {
      if (w.state === 'installed' && container.controller) offerUpdate(w);
    });
  });
  // Only the tab whose button was tapped reloads; others keep their state.
  container.addEventListener('controllerchange', () => {
    if (requested) location.reload();
  });
  const check = () => void reg.update().catch(() => undefined);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check());
  setInterval(check, 60 * 60 * 1000);
};

// ───────────────────────────────── install UX ─────────────────────────────────
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export const isStandalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
export const isIos = (ua: string, platform: string, touchPoints: number) => /iphone|ipad|ipod/i.test(ua) || (platform === 'MacIntel' && touchPoints > 1);

let deferred: BeforeInstallPromptEvent | null = null;
let installed = false;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferred = e as BeforeInstallPromptEvent;
  const box = $('pwa-install');
  if (box) box.hidden = false;
});
window.addEventListener('appinstalled', () => {
  installed = true;
  const box = $('pwa-install');
  if (box) box.hidden = true;
});

/** Runs on every page (first load and each client-side navigation): the
 * install box is part of the page and is replaced with it. Only element
 * handlers (onclick) are set here, so nothing doubles up. */
const setupInstall = () => {
  const box = $('pwa-install');
  const btn = $('pwa-install-btn');
  const hint = $('pwa-ios-hint');
  if (!box || !btn || !hint || isStandalone() || installed) return;
  if (isIos(navigator.userAgent, (navigator as { platform?: string }).platform ?? '', navigator.maxTouchPoints)) {
    box.hidden = false;
    btn.onclick = () => (hint.hidden = !hint.hidden);
    const close = $('pwa-ios-close');
    if (close) close.onclick = () => (hint.hidden = true);
    return;
  }
  box.hidden = !deferred;
  btn.onclick = async () => {
    if (!deferred) return;
    await deferred.prompt();
    await deferred.userChoice.catch(() => null);
    deferred = null;
    box.hidden = true;
  };
};

// ─────────────────── outbox (answers recorded while offline) ───────────────────
const OUTBOX = 'vt-outbox';
let flushing = false;
const flushOutbox = async () => {
  // The learning screen runs its own flush loop on the same outbox.
  if (flushing || document.getElementById('session-data')) return;
  flushing = true;
  try {
    for (;;) {
      let box: unknown[];
      try {
        box = JSON.parse(localStorage.getItem(OUTBOX) ?? '[]');
      } catch {
        return;
      }
      if (!Array.isArray(box)) return;
      // All answers delivered: now the rounds (they mark the to-dos as done).
      if (!box.length) return void (await flushPendingRounds());
      const res = await fetch('/api/review', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(box[0]),
      }).catch(() => null);
      if (!res || res.status >= 500 || res.status === 401) return;
      // Re-read: another page may have changed the box meanwhile.
      const now = JSON.parse(localStorage.getItem(OUTBOX) ?? '[]') as unknown[];
      localStorage.setItem(OUTBOX, JSON.stringify(JSON.stringify(now[0]) === JSON.stringify(box[0]) ? now.slice(1) : now));
    }
  } finally {
    flushing = false;
  }
};

void registerSw();
const onPageLoad = () => {
  setupInstall();
  void flushOutbox();
};
// Links back (✕, ← Zurück, "Fertig") slide like the browser's back button.
document.addEventListener('astro:before-preparation', (e) => {
  const ev = e as Event & { sourceElement?: Element; direction?: string };
  if (ev.sourceElement?.closest?.('[data-back]')) ev.direction = 'back';
});
// ClientRouter: astro:page-load fires on the first load and after every navigation.
document.addEventListener('astro:page-load', onPageLoad);
if (document.readyState !== 'loading') onPageLoad();
window.addEventListener('online', () => void flushOutbox());
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void flushOutbox());
