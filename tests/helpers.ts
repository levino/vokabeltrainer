import { readFileSync, readdirSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';

/** Splits a migration into statements; a CREATE TRIGGER … BEGIN … END block
 * (with semicolons inside) stays one statement. */
export const statements = (sql: string) => {
  const out: string[] = [];
  let buf = '';
  for (const part of sql.split(';')) {
    buf = buf ? `${buf};${part}` : part;
    if (/^\s*CREATE\s+TRIGGER\b/i.test(buf) && !/\bEND\s*$/i.test(buf)) continue;
    if (buf.trim()) out.push(buf.trim());
    buf = '';
  }
  return out;
};

/** A fresh, in-memory D1 database with all migrations applied. */
export const freshDb = async () => {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: false });
  const db = proxy.env.DB;
  for (const f of readdirSync('migrations').sort()) {
    const sql = readFileSync(`migrations/${f}`, 'utf8').replace(/--.*$/gm, '');
    for (const stmt of statements(sql)) await db.prepare(stmt).run();
  }
  return { db, dispose: () => proxy.dispose() };
};
