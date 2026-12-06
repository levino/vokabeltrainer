import { readFileSync, readdirSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';

/** A fresh, in-memory D1 database with all migrations applied. */
export const freshDb = async () => {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: false });
  const db = proxy.env.DB;
  for (const f of readdirSync('migrations').sort()) {
    const sql = readFileSync(`migrations/${f}`, 'utf8').replace(/--.*$/gm, '');
    for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  }
  return { db, dispose: () => proxy.dispose() };
};
