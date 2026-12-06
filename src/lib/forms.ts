import { UserError } from './db';

/** Runs a form action; returns a message for the page or rethrows real errors. */
export const handleForm = async (
  request: Request,
  actions: Record<string, (f: FormData) => Promise<string | Response>>,
): Promise<{ ok?: string; error?: string; response?: Response }> => {
  if (request.method !== 'POST') return {};
  const form = await request.formData();
  const action = actions[String(form.get('_action') ?? '')];
  if (!action) return { error: 'Unbekannte Aktion.' };
  try {
    const r = await action(form);
    return typeof r === 'string' ? { ok: r } : { response: r };
  } catch (e) {
    if (e instanceof UserError) return { error: e.message };
    throw e;
  }
};

export const field = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
export const intField = (f: FormData, k: string) => {
  const v = field(f, k);
  return v === '' ? undefined : Number(v);
};
