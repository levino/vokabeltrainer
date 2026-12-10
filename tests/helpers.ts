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

/** Test shortcut: one graded answer as the tablet sends it, in a session of
 * its own (kind from the format, or `practice`; finished at once). */
export const answer = async (
  db: D1Database,
  kid: import('../src/lib/db').Kid,
  a: { vocabId: string; grade: import('../src/lib/srs').Grade; format?: import('../src/lib/answers').AnswerFormat; kind?: string; practice?: boolean },
  t = Date.now(),
) => {
  const { recordAnswer } = await import('../src/lib/db');
  const { resultOf } = await import('../src/lib/answers');
  const format = a.format ?? 'oral';
  const kind = a.kind ?? (a.practice ? 'practice' : format === 'mc' ? 'mc' : format === 'oral' ? 'oral' : 'written');
  const sessionId = crypto.randomUUID();
  await db.prepare('INSERT INTO sessions (id, student_id, kind, started_at, finished_at) VALUES (?, ?, ?, ?, ?)').bind(sessionId, kid.id, kind, t, t).run();
  return recordAnswer(db, kid, { id: crypto.randomUUID(), sessionId, vocabId: a.vocabId, format, result: resultOf(a.grade, format) }, t);
};
