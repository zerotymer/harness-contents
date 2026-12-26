// Small DOM helpers. Text always goes in through text nodes (never innerHTML), so stored content is inert;
// the only HTML insertion is `trustedHtml`, used for the sanitized md preview and the diff view.
import { lang, locale, t, translateError } from './i18n.js';

/**
 * `h('button.primary', { onclick }, t('Save'))`: a tag with optional `.class`es, then attributes/properties,
 * then children (strings become text nodes; null/false are skipped; arrays are flattened).
 */
export function h(spec, attrs, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = [el.className, value].filter(Boolean).join(' ');
    else if (key in el && typeof value !== 'string') el[key] = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Replaces the children of `el`. */
export function mount(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

/** Inserts HTML that has already been sanitized (md preview, diff2html output after DOMPurify). */
export function trustedHtml(el, sanitizedHtml) {
  el.innerHTML = sanitizedHtml;
  return el;
}

/** A short-lived message at the bottom of the page; several stack instead of overlapping. */
export function toast(message, kind = 'info') {
  let stack = document.getElementById('toasts');
  if (!stack) {
    stack = h('div.toasts', { id: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(stack);
  }
  const el = h(`div.toast.${kind}`, message);
  stack.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 6000 : 3000);
}

/** Runs an async action from a button, disabling it meanwhile and showing errors as toasts. */
export function action(fn) {
  return async (event) => {
    const button = event?.currentTarget;
    if (button) button.disabled = true;
    try {
      await fn(event);
    } catch (error) {
      toast(describeError(error), 'error');
    } finally {
      if (button?.isConnected) button.disabled = false;
    }
  };
}

const ERROR_TEXT = {
  not_found: t('Not found, or not permitted.'),
  precondition_failed: t('Someone saved a newer revision. Reload and apply your change again.'),
  precondition_required: t('The save needs the revision it is based on. Reload and try again.'),
};

export function describeError(error) {
  if (error?.code && ERROR_TEXT[error.code]) return ERROR_TEXT[error.code];
  return translateError(lang, error?.code, error?.message) || error?.message || String(error);
}

/** A save warning from the API; the only kind is a large file (`src/storage/limits.ts`). */
export function describeWarning(warning) {
  const large = /^(.*): file is larger than (\d+) bytes$/s.exec(warning);
  return large ? t('{path}: file is larger than {bytes} bytes', { path: large[1], bytes: large[2] }) : warning;
}

/** Copies text to the clipboard with feedback. */
export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(t('Copied.'));
  } catch {
    toast(t('Copy failed; select the text and copy it by hand.'), 'error');
  }
}

export const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString(locale) : '—');
