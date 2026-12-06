// Astro integration: bundles src/pwa/sw.ts to /sw.js.
// - build: writes dist/client/sw.js with the precache list (hashed /_astro/*
//   files, icons, offline page) and a version hash of their contents, so every
//   deploy that changes the app shell yields a new SW (→ update banner).
// - dev: serves /sw.js on the fly (version "dev", only the offline page precached).
// Cache headers for /sw.js come from public/_headers (Cloudflare static assets).
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AstroIntegration } from 'astro';
import { build } from 'vite';
import { OFFLINE_URL, precacheable } from './rules';

const entry = fileURLToPath(new URL('./sw.ts', import.meta.url));

export const bundleSw = async (version: string, precache: string[]): Promise<string> => {
  const out = await build({
    configFile: false,
    logLevel: 'warn',
    publicDir: false,
    define: { __SW_VERSION__: JSON.stringify(version), __SW_PRECACHE__: JSON.stringify(precache) },
    build: {
      write: false,
      minify: true,
      sourcemap: false,
      emptyOutDir: false,
      lib: { entry, formats: ['iife'], name: 'vtsw', fileName: () => 'sw.js' },
    },
  });
  const outputs = (Array.isArray(out) ? out : [out]) as { output: { type: string; code?: string }[] }[];
  const chunk = outputs[0].output.find((o) => o.type === 'chunk');
  if (!chunk?.code) throw new Error('pwa: service worker bundle is empty');
  return chunk.code;
};

const walk = async (dir: string): Promise<string[]> => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])));
  return files.flat();
};

export default function pwa(): AstroIntegration {
  let clientDir: URL;
  return {
    name: 'vokabeltrainer-pwa',
    hooks: {
      'astro:config:done': ({ config }) => {
        clientDir = config.build.client;
      },
      'astro:server:setup': ({ server }) => {
        server.middlewares.use(async (req, res, next) => {
          if (req.url?.split('?')[0] !== '/sw.js') return next();
          try {
            const code = await bundleSw('dev', [OFFLINE_URL]);
            res.setHeader('content-type', 'text/javascript; charset=utf-8');
            res.setHeader('cache-control', 'no-cache');
            res.end(code);
          } catch (e) {
            next(e);
          }
        });
      },
      'astro:build:done': async ({ logger }) => {
        const root = fileURLToPath(clientDir);
        const files = (await walk(root)).map((f) => ({ file: f, path: `/${relative(root, f).split(sep).join('/')}` })).filter((f) => precacheable(f.path));
        files.sort((a, b) => a.path.localeCompare(b.path));
        const hash = createHash('sha256');
        for (const src of ['./sw.ts', './rules.ts']) hash.update(await readFile(new URL(src, import.meta.url)));
        for (const f of files) hash.update(f.path).update(await readFile(f.file));
        const version = hash.digest('hex').slice(0, 12);
        const precache = files.map((f) => f.path);
        await writeFile(join(root, 'sw.js'), await bundleSw(version, precache));
        logger.info(`sw.js ${version}: ${precache.length} files precached`);
      },
    },
  };
}
