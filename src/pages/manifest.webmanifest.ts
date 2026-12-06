import type { APIRoute } from 'astro';

export const GET: APIRoute = () =>
  new Response(
    JSON.stringify({
      name: 'Vokabeltrainer',
      short_name: 'Vokabeln',
      start_url: '/',
      display: 'standalone',
      background_color: '#fdf8f0',
      theme_color: '#fdf8f0',
      lang: 'de',
      icons: [
        { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/icon-180.png', sizes: '180x180', type: 'image/png' },
      ],
    }),
    { headers: { 'content-type': 'application/manifest+json' } },
  );
