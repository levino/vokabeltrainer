/**
 * Page lifecycle for scripts with Astro's ClientRouter (view transitions):
 * a bundled module runs only once, but pages come and go. `onPage(selector,
 * init)` runs `init` on every page that contains `selector` (first load and
 * every client-side navigation, `astro:page-load`) and calls the cleanup it
 * returns when the page is left (`astro:before-swap`, `pagehide`). Each page
 * is initialised at most once (the matched element is marked), so listeners
 * and timers never double up.
 */
type Cleanup = (() => void) | void;

export const onPage = (selector: string, init: () => Cleanup) => {
  let cleanup: (() => void) | null = null;
  const stop = () => {
    const c = cleanup;
    cleanup = null;
    c?.();
  };
  const run = () => {
    const root = document.querySelector<HTMLElement>(selector);
    if (!root || root.dataset.vtInit) return;
    stop();
    root.dataset.vtInit = '1';
    cleanup = init() || null;
  };
  document.addEventListener('astro:page-load', run);
  document.addEventListener('astro:before-swap', stop);
  window.addEventListener('pagehide', stop);
  // Back to a page from the back-forward cache: it was cleaned up on pagehide, start it again.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    const root = document.querySelector<HTMLElement>(selector);
    if (root) delete root.dataset.vtInit;
    run();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
};

/** Short haptic feedback where supported (Android; iOS ignores it). */
export const buzz = (ms: number | number[] = 12) => {
  try {
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) navigator.vibrate?.(ms);
  } catch {
    /* not supported */
  }
};
