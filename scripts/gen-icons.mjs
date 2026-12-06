// Regenerates the PNG app icons from public/icon.svg (run after changing the SVG):
//   node scripts/gen-icons.mjs
// icon-180 (apple-touch-icon) is full-bleed without transparency.
// "any" icons keep the rounded square; "maskable" icons are full-bleed with the
// motif shrunk into the 80 % safe zone so Android's circle/squircle masks don't clip it.
import { readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const pub = new URL('../public/', import.meta.url);
const svg = await readFile(new URL('icon.svg', pub), 'utf8');
const inner = svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
// Drop the rounded background rect, keep the cards.
const motif = inner.replace(/<rect width="512" height="512"[^>]*\/>/, '');
const maskable = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#2563eb"/><g transform="translate(256 256) scale(0.76) translate(-256 -256)">${motif}</g></svg>`;

// iOS rounds the corners itself and paints transparency black: full-bleed, larger motif.
const apple = maskable.replace('scale(0.76)', 'scale(0.9)');

const png = (src, size) =>
  sharp(Buffer.from(src), { density: Math.ceil((72 * size * 2) / 512) })
    .resize(size, size)
    .png({ palette: true, quality: 90, compressionLevel: 9 })
    .toBuffer();
const out = {
  'icon-180.png': [apple, 180],
  'icon-192.png': [svg, 192],
  'icon-512.png': [svg, 512],
  'icon-maskable-192.png': [maskable, 192],
  'icon-maskable-512.png': [maskable, 512],
};
for (const [name, [src, size]] of Object.entries(out)) {
  const buf = await png(src, size);
  await writeFile(new URL(name, pub), buf);
  console.log(name, buf.length, 'bytes');
}
