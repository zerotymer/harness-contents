import { randomUUID } from 'node:crypto';
import { ValidationError } from './errors.ts';

/** A user-facing name: `display` keeps the entered form, `key` is used for case-insensitive comparison. */
export interface NormalizedName {
  display: string;
  key: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Max length (code points) of aliases, `tags` and version tags (spec §4-1). */
export const NAME_MAX = 64;
/** Max length (code points) of a file path inside an item. */
export const PATH_MAX = 255;

// Hangul, Latin letters, digits, space and `- _ . ( ) + #` (spec §4-1).
const NAME_RE = /^[\p{Script=Hangul}A-Za-z0-9 _.()+#-]+$/u;
const SCRIPT_LANG_RE = /^[a-z0-9][a-z0-9+#._-]{0,31}$/;

export const LATEST = 'latest';

export function newId(): string {
  return randomUUID();
}

/** Case-insensitive comparison key. */
export function foldKey(value: string): string {
  return value.toLowerCase().normalize('NFC');
}

/** Validates a UUID and returns it in canonical lower case. */
export function normalizeUuid(raw: string): string {
  const id = raw.trim().toLowerCase();
  if (!UUID_RE.test(id)) throw new ValidationError('invalid_uuid', `not a UUID: "${raw}"`);
  return id;
}

function normalizeName(kind: string, raw: string): NormalizedName {
  const display = raw.normalize('NFC').trim();
  const length = [...display].length;
  if (length < 1 || length > NAME_MAX) {
    throw new ValidationError(`invalid_${kind}`, `${kind} must be 1-${NAME_MAX} characters`);
  }
  if (!NAME_RE.test(display)) {
    throw new ValidationError(
      `invalid_${kind}`,
      `${kind} may contain only Hangul, Latin letters, digits, spaces and - _ . ( ) + #`,
    );
  }
  return { display, key: foldKey(display) };
}

export function normalizeAlias(raw: string): NormalizedName {
  return normalizeName('alias', raw);
}

export function normalizeTag(raw: string): NormalizedName {
  return normalizeName('tag', raw);
}

/** Version tags additionally forbid spaces, all-digit names (revision numbers) and the reserved `latest`. */
export function normalizeVersionTag(raw: string): NormalizedName {
  const name = normalizeName('version_tag', raw);
  if (name.display.includes(' '))
    throw new ValidationError('invalid_version_tag', 'version tag must not contain spaces');
  if (/^[0-9]+$/.test(name.display)) {
    throw new ValidationError('invalid_version_tag', 'version tag must not be all digits (reserved for revisions)');
  }
  if (name.key === LATEST) throw new ValidationError('reserved_version_tag', '"latest" is managed by the server');
  return name;
}

/**
 * Normalizes a relative file path inside an item. Rejects absolute paths, `.`/`..`/empty segments,
 * backslashes and control characters. Comparison is case-insensitive via `key`.
 */
export function normalizeFilePath(raw: string): NormalizedName {
  const display = raw.normalize('NFC');
  const length = [...display].length;
  if (length < 1 || length > PATH_MAX) {
    throw new ValidationError('invalid_path', `path must be 1-${PATH_MAX} characters`);
  }
  if (/[\p{Cc}\\]/u.test(display)) {
    throw new ValidationError('invalid_path', 'path must not contain control characters or backslashes');
  }
  if (display.startsWith('/') || /^[A-Za-z]:/.test(display)) {
    throw new ValidationError('invalid_path', 'path must be relative');
  }
  for (const segment of display.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ValidationError('invalid_path', 'path must not contain empty, "." or ".." segments');
    }
    if (segment !== segment.trim()) {
      throw new ValidationError('invalid_path', 'path segments must not start or end with spaces');
    }
  }
  return { display, key: foldKey(display) };
}

/** Script language label such as `js`, `py`, `sh` (lower-cased). */
export function normalizeScriptLang(raw: string): string {
  const lang = raw.trim().toLowerCase();
  if (!SCRIPT_LANG_RE.test(lang)) {
    throw new ValidationError('invalid_script_lang', `invalid script language: "${raw}"`);
  }
  return lang;
}

/** Normalizes a list of names, dropping case-insensitive duplicates (first spelling wins). */
export function uniqueNames(raws: readonly string[], normalize: (raw: string) => NormalizedName): NormalizedName[] {
  const seen = new Map<string, NormalizedName>();
  for (const raw of raws) {
    const name = normalize(raw);
    if (!seen.has(name.key)) seen.set(name.key, name);
  }
  return [...seen.values()];
}
