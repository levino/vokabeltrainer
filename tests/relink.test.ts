import { afterAll, beforeAll, expect, it } from 'vitest';
import * as data from '../src/lib/db';
import { freshDb } from './helpers';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => ({ db, dispose } = await freshDb()));
afterAll(() => dispose());

it('re-links an account by verified e-mail when the identity provider changes', async () => {
  const old = await data.upsertUserFromOidc(db, { sub: 'old-idp-1', email: 'Eltern@Example.test', name: 'Eltern' });
  const moved = await data.upsertUserFromOidc(db, { sub: 'new-idp-9', email: 'eltern@example.test', name: 'Eltern' });
  expect(moved.id).toBe(old.id);
  const again = await data.upsertUserFromOidc(db, { sub: 'new-idp-9', email: 'eltern@example.test' });
  expect(again.id).toBe(old.id);
});

it('does not re-link without an e-mail (unverified addresses are passed as null)', async () => {
  const a = await data.upsertUserFromOidc(db, { sub: 'old-idp-2', email: 'zwei@example.test' });
  const b = await data.upsertUserFromOidc(db, { sub: 'new-idp-2', email: null });
  expect(b.id).not.toBe(a.id);
});
