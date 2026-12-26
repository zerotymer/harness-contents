// UI language (spec §6-3): English or Korean. The English text is itself the key — `t('Browse')` — so English
// needs no dictionary and a missing translation falls back to it. `src/http/i18n.test.ts` keeps `ko.js` complete.
import { ko, koEditor, koErrors } from './ko.js';

const LANG_KEY = 'hcs.lang';

/** The stored choice if valid, else the first supported browser language, else English. */
export function pickLang(stored, preferred = []) {
  if (stored === 'en' || stored === 'ko') return stored;
  for (const tag of preferred) {
    const base = tag.toLowerCase().split('-')[0];
    if (base === 'en' || base === 'ko') return base;
  }
  return 'en';
}

/** `text` in `lang`, with `{name}` placeholders filled from `vars`. */
export function translate(lang, text, vars = {}) {
  const template = (lang === 'ko' && ko[text]) || text;
  return template.replace(/\{(\w+)\}/g, (whole, name) => (Object.hasOwn(vars, name) ? String(vars[name]) : whole));
}

/** The Korean text for an API error `code`, followed by the server's (English) detail where it adds something. */
export function translateError(lang, code, detail) {
  if (lang !== 'ko' || !Object.hasOwn(koErrors, code)) return undefined;
  return detail && detail !== code ? `${koErrors[code]} (${detail})` : koErrors[code];
}

// Fixed for the life of the page: changing the language reloads it. (Node tests import this without a page.)
const inBrowser = typeof document !== 'undefined';
export const lang = inBrowser ? pickLang(localStorage.getItem(LANG_KEY), navigator.languages) : 'en';
if (inBrowser) document.documentElement.lang = lang;

export const t = (text, vars) => translate(lang, text, vars);

/** For dates: the browser's own regional variant of the UI language (e.g. en-GB) when it has one. */
export const locale =
  (inBrowser && navigator.languages.find((tag) => tag.toLowerCase().split('-')[0] === lang)) || lang;

/** CodeMirror's own interface texts; empty for English. */
export const editorPhrases = lang === 'ko' ? koEditor : {};

/** Stores the choice and reloads; the browser asks first if the editor has unsaved changes. */
export function switchLang(next) {
  localStorage.setItem(LANG_KEY, next);
  location.reload();
}
