import type { APIRoute } from 'astro';

/** Web app manifest (public, see PUBLIC in src/middleware.ts). Colors match
 * --bg in src/styles/global.css; icons: scripts/gen-icons.mjs. */
const manifest = {
  id: '/',
  name: 'Vokabeltrainer',
  short_name: 'Vokabeln',
  description: 'Vokabeln lernen am Tablet – mit Lernkartei, Vorlesen und Tests.',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'any',
  background_color: '#fdf8f0',
  theme_color: '#fdf8f0',
  lang: 'de',
  dir: 'ltr',
  categories: ['education', 'kids'],
  icons: [
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
    { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
  shortcuts: [
    { name: 'Lernen', short_name: 'Lernen', url: '/', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }] },
    { name: 'Elternbereich', short_name: 'Eltern', url: '/eltern', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }] },
  ],
};

export const GET: APIRoute = () =>
  new Response(JSON.stringify(manifest), {
    headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
