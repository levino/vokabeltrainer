import type { AstroGlobal } from 'astro';
import { db, speechQueue } from './config';
import { handlePagePost } from './eltern-forms';

/** handlePagePost with the Worker's bindings (see src/lib/eltern-forms.ts). */
export const pagePost = (astro: Pick<AstroGlobal, 'request' | 'locals' | 'cookies' | 'url' | 'redirect'>) =>
  handlePagePost(astro, { db: db(), speechQueue: speechQueue() });

/** A posted field for re-filling a form after an error, else the stored value. */
export const refill = (form: FormData | null, key: string, stored: string | null | undefined = '') => {
  const v = form?.get(key);
  return typeof v === 'string' ? v : (stored ?? '');
};
