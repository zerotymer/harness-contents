import { ValidationError } from '../storage/errors.ts';
import { foldKey, LATEST, normalizeUuid, normalizeVersionTag } from '../storage/normalize.ts';

/** What `@<ref>` selects: the newest revision, a revision number or a version tag (spec §4-2). */
export type Ref = { kind: 'latest' } | { kind: 'rev'; rev: number } | { kind: 'tag'; name: string };

export interface Address {
  repositoryId: string;
  itemId: string;
  ref: Ref;
}

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/** Regex for one UUID (any case), e.g. for MCP input schemas. */
export const UUID_PATTERN = `^${UUID}$`;

/**
 * Regex for `<repository UUID>/<item UUID>[@<ref>]`, for early rejection (e.g. MCP input schemas).
 * The ref part is checked loosely here; `parseAddress` applies the full version-tag rules.
 */
export const ADDRESS_PATTERN = `^${UUID}/${UUID}(@[^/@\\s][^/@]{0,63})?$`;

const ADDRESS_RE = new RegExp(`^(${UUID})/(${UUID})(?:@(.*))?$`);

function invalid(raw: string): ValidationError {
  return new ValidationError('invalid_address', `not an address of the form <repository>/<item>[@<ref>]: "${raw}"`);
}

/** Parses a ref. Empty or missing means `latest`; all digits is a revision number; anything else a version tag. */
export function parseRef(raw: string | undefined | null): Ref {
  if (raw === undefined || raw === null) return { kind: 'latest' };
  const text = raw.normalize('NFC').trim();
  if (foldKey(text) === LATEST) return { kind: 'latest' };
  if (/^[0-9]+$/.test(text)) {
    const rev = Number(text);
    if (!Number.isSafeInteger(rev) || rev < 1) throw new ValidationError('invalid_ref', `invalid revision: "${raw}"`);
    return { kind: 'rev', rev };
  }
  try {
    return { kind: 'tag', name: normalizeVersionTag(text).display };
  } catch {
    throw new ValidationError('invalid_ref', `invalid ref: "${raw}"`);
  }
}

/** Parses `<repository UUID>/<item UUID>[@<ref>]`. Without `@` the ref is `latest`. */
export function parseAddress(raw: string): Address {
  const match = ADDRESS_RE.exec(raw.trim());
  if (!match) throw invalid(raw);
  const [, repo, item, ref] = match;
  if (ref === '') throw invalid(raw);
  return { repositoryId: normalizeUuid(repo as string), itemId: normalizeUuid(item as string), ref: parseRef(ref) };
}

export function formatRef(ref: Ref): string {
  if (ref.kind === 'latest') return LATEST;
  return ref.kind === 'rev' ? String(ref.rev) : ref.name;
}

/** Formats an address. `latest` is left implicit unless `explicitLatest` is set. */
export function formatAddress(repositoryId: string, itemId: string, ref?: Ref | number | null): string {
  const base = `${repositoryId}/${itemId}`;
  if (ref === undefined || ref === null) return base;
  if (typeof ref === 'number') return `${base}@${ref}`;
  return ref.kind === 'latest' ? base : `${base}@${formatRef(ref)}`;
}
