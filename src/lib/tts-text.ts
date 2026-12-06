/** What a voice reads for a card text. Vocabulary entries carry notation that
 * a voice must not read out literally: alternatives ("laufen; rennen",
 * "der/die"), dictionary abbreviations ("etw.", "jdn.", "sb.", "sth."),
 * placeholders ("~", "…") and notes in brackets ("(ugs.)", "[AE]"). This turns
 * them into plain speech for the language of the text. Shared by the server
 * (Azure clip + R2 cache key) and the browser fallback (speechSynthesis); it
 * is idempotent, so normalising twice gives the same text and the same key. */

import { baseLang } from './voices';

/** "or" per language: "der/die" → "der oder die". Others get a comma pause. */
const OR: Record<string, string> = {
  de: 'oder', en: 'or', fr: 'ou', es: 'o', it: 'o', nl: 'of', pt: 'ou', pl: 'lub', sv: 'eller', da: 'eller', tr: 'veya', ru: 'или', el: 'ή',
};
/** "and" for a stray "&". */
const AND: Record<string, string> = {
  de: 'und', en: 'and', fr: 'et', es: 'y', it: 'e', nl: 'en', pt: 'e', pl: 'i', sv: 'och', da: 'og', tr: 've', ru: 'и', el: 'και',
};

type Abbr = [RegExp, string];
/** Matches an abbreviation as a whole word: "z.B." also as "z. B.", a lower-case
 * first letter also capitalised ("Etw."). Case-sensitive otherwise ("BE" ≠ "be"). */
const word = (abbr: string) => {
  const first = abbr[0];
  const head = first.toLowerCase() === first && first.toUpperCase() !== first ? `[${first}${first.toUpperCase()}]` : first;
  // Escape dots; a dot inside the abbreviation may be followed by a space.
  const rest = [...abbr.slice(1)].map((c, i, a) => (c === '.' ? (i < a.length - 1 ? '\\.\\s?' : '\\.') : c)).join('');
  return new RegExp(`(?<![\\p{L}\\p{N}])${head}${rest}(?![\\p{L}\\p{N}])`, 'gu');
};

/** Dictionary abbreviations per language (longest first). */
const ABBR: Record<string, Abbr[]> = {
  de: [
    [word('jmdm.'), 'jemandem'], [word('jmdn.'), 'jemanden'], [word('jmds.'), 'jemandes'], [word('jmd.'), 'jemand'],
    [word('jdm.'), 'jemandem'], [word('jdn.'), 'jemanden'], [word('jds.'), 'jemandes'], [word('jd.'), 'jemand'],
    [word('etw.'), 'etwas'], [word('z.B.'), 'zum Beispiel'], [word('usw.'), 'und so weiter'], [word('o.Ä.'), 'oder Ähnliches'],
    [word('bzw.'), 'beziehungsweise'], [word('ca.'), 'circa'], [word('Pl.'), ''], [word('ugs.'), ''], [word('umg.'), ''],
  ],
  en: [
    [word("sb.'s"), "somebody's"], [word("sth.'s"), "something's"], [word("sb's"), "somebody's"], [word("sth's"), "something's"],
    [word('sb.'), 'somebody'], [word('sth.'), 'something'], [word('sb'), 'somebody'], [word('sth'), 'something'],
    [word('s.o.'), 'someone'], [word('s.th.'), 'something'], [word('e.g.'), 'for example'], [word('etc.'), 'et cetera'],
    [word('esp.'), 'especially'], [word('pl.'), ''], [word('infml.'), ''], [word('AE'), ''], [word('BE'), ''],
  ],
  fr: [[word('qn'), "quelqu'un"], [word('qc'), 'quelque chose'], [word('qch'), 'quelque chose'], [word('qqn'), "quelqu'un"], [word('qqch'), 'quelque chose'], [word('fam.'), '']],
  es: [[word('algn'), 'alguien'], [word('alg.'), 'alguien'], [word('fam.'), '']],
  it: [[word('qc'), 'qualcosa'], [word('qd'), 'qualcuno'], [word('qn'), 'qualcuno']],
};

/** Notes in round brackets that are dropped instead of read: grammar labels. */
const NOTE = /^(?:[mfn]|pl|sg|pl\.|sg\.|m\/f|f\/m|ugs\.?|umg\.?|fam\.?|inf\.?|infml\.?|form\.?|AE|BE|BrE|AmE|US|UK|irr\.?|unregelm\.?|n\.?\s?pl\.?)$/i;

export const ttsText = (text: string, lang: string): string => {
  const l = baseLang(lang);
  let s = text.normalize('NFC');
  // Notes in square or curly brackets (pronunciation, remarks) are not read.
  s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ');
  // Round brackets: grammar labels go, optional parts ("(sich) freuen") are read without brackets.
  s = s.replace(/\(([^()]*)\)/g, (_, inner: string) => (NOTE.test(inner.trim()) || !inner.trim() ? ' ' : ` ${inner} `));
  for (const [re, by] of ABBR[l] ?? []) s = s.replace(re, by);
  // Alternatives: "der/die" → "der oder die"; ";" and "|" → comma pause.
  s = s.replace(/\s*\/\s*/g, OR[l] ? ` ${OR[l]} ` : ', ');
  s = s.replace(/\s*[;|]\s*/g, ', ');
  s = s.replace(/\s&\s/g, AND[l] ? ` ${AND[l]} ` : ', ');
  // Placeholders and symbols a voice would read out ("Tilde", "Prozent", "Stern").
  s = s.replace(/\.{2,}|…|_{2,}/g, ' ');
  s = s.replace(/(?<!\d\s?)%/g, ' ');
  s = s.replace(/[~*#+=<>\\^`"“”„«»_&@§$]/g, ' ');
  // A dash between spaces is a pause; leading/trailing dashes are markers ("-ing" stays).
  s = s.replace(/\s[-–—]+\s/g, ', ');
  // Tidy up: spaces, repeated or dangling commas.
  s = s.replace(/\s+/g, ' ').replace(/\s+([,.!?:])/g, '$1');
  s = s.replace(/,(\s*,)+/g, ',').replace(/^[\s,.:–—]+|[\s,:–—-]+$/g, '');
  return s.replace(/\s+/g, ' ').trim();
};
