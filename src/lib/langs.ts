export const LANGUAGES: Record<string, string> = {
  de: 'Deutsch',
  en: 'Englisch',
  fr: 'Französisch',
  es: 'Spanisch',
  it: 'Italienisch',
  la: 'Latein',
  nl: 'Niederländisch',
  pt: 'Portugiesisch',
  ru: 'Russisch',
  pl: 'Polnisch',
  tr: 'Türkisch',
  zh: 'Chinesisch',
  ja: 'Japanisch',
  el: 'Griechisch',
  sv: 'Schwedisch',
  da: 'Dänisch',
};
export const languageName = (code: string) => LANGUAGES[code] ?? code;
