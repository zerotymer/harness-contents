import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { GuardedContent } from '../auth/guarded-content.ts';
import { denied } from '../auth/permissions.ts';
import { type Address, formatAddress, parseAddress } from '../domain/address.ts';
import { etagOf, ifNoneMatchHit } from '../domain/etag.ts';
import type { FileInput, ItemKey, ItemSummary, ItemView, RevisionEntry, SaveResult } from '../domain/items.ts';
import { ITEM_KINDS } from '../domain/items.ts';
import { ValidationError } from '../storage/errors.ts';
import { normalizeFilePath, normalizeUuid } from '../storage/normalize.ts';
import type { ItemKind, RevisionFile } from '../storage/store.ts';
import type { AuthEnv } from './auth.ts';
import { onError, problem } from './problem.ts';

/**
 * REST API v1 (spec §6-1): a thin layer over `GuardedContent`, which does every permission check.
 * Bodies are JSON with snake_case fields (the spec's names, e.g. `script_lang`); errors are
 * `application/problem+json`; denial and absence are the same `404`.
 */

// --- request helpers ---------------------------------------------------------------------------

function badRequest(message: string): ValidationError {
  return new ValidationError('invalid_request', message);
}

/** `{item}` of a read path: `<item UUID>[@<ref>]`. */
function readAddress(c: Context): Address {
  return parseAddress(`${c.req.param('repo')}/${c.req.param('item')}`);
}

/** `{item}` of a write path: the item UUID alone, since a write always follows the latest revision. */
function writeKey(c: Context): ItemKey {
  const item = c.req.param('item') ?? '';
  if (item.includes('@')) throw new ValidationError('invalid_address', 'writes take the item UUID without @<ref>');
  const address = parseAddress(`${c.req.param('repo')}/${item}`);
  return { repositoryId: address.repositoryId, itemId: address.itemId };
}

/** The JSON object in the body. With `emptyIsObject`, an empty body counts as `{}`. */
async function jsonBody(c: Context, options: { emptyIsObject?: boolean } = {}): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (options.emptyIsObject && text.trim() === '') return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ValidationError('invalid_json', 'the request body must be a JSON object');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('invalid_json', 'the request body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string`);
  return value;
}

function optionalStrings(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    throw badRequest(`"${key}" must be an array of strings`);
  }
  return value;
}

function filesOf(body: Record<string, unknown>): FileInput[] {
  const files = body.files;
  if (!Array.isArray(files) || files.length === 0) throw badRequest('"files" must be a non-empty array');
  return files.map((file, index) => {
    if (file === null || typeof file !== 'object' || Array.isArray(file)) {
      throw badRequest(`files[${index}] must be an object`);
    }
    const { path, body: text, script_lang: scriptLang } = file as Record<string, unknown>;
    if (typeof path !== 'string') throw badRequest(`files[${index}].path must be a string`);
    if (typeof text !== 'string') throw badRequest(`files[${index}].body must be a string`);
    if (scriptLang !== undefined && scriptLang !== null && typeof scriptLang !== 'string') {
      throw badRequest(`files[${index}].script_lang must be a string or null`);
    }
    // Omitted means "infer from the extension"; null means "not a script".
    return scriptLang === undefined ? { path, body: text } : { path, body: text, scriptLang };
  });
}

function kindOf(value: unknown): ItemKind {
  if (typeof value !== 'string' || !ITEM_KINDS.includes(value as ItemKind)) {
    throw new ValidationError('invalid_kind', `"kind" must be one of ${ITEM_KINDS.join(', ')}`);
  }
  return value as ItemKind;
}

// --- response shapes (snake_case, spec §4 and §6-1) ------------------------------------------------

const fileJson = (file: RevisionFile) => ({
  path: file.path,
  sha256: file.sha256,
  size: file.size,
  script_lang: file.scriptLang,
});

function itemJson(view: ItemView) {
  const { item, revision } = view;
  return {
    address: view.address,
    resolved_address: view.resolvedAddress,
    repository_id: item.repositoryId,
    item_id: item.id,
    kind: item.kind,
    aliases: item.aliases,
    forked_from: item.forkedFrom
      ? { repository_id: item.forkedFrom.repositoryId, item_id: item.forkedFrom.itemId, rev: item.forkedFrom.rev }
      : null,
    created_at: item.createdAt,
    rev: revision.rev,
    version: revision.version,
    tags: revision.tags,
    attributes: revision.attributes,
    message: revision.message,
    revised_at: revision.createdAt,
    version_tags: view.versionTags.map((tag) => ({ name: tag.name, rev: tag.rev })),
    files: revision.files.map(fileJson),
  };
}

const summaryJson = (summary: ItemSummary) => ({
  address: summary.address,
  repository_id: summary.repositoryId,
  item_id: summary.itemId,
  kind: summary.kind,
  rev: summary.rev,
  version: summary.version,
  aliases: summary.aliases,
});

const revisionJson = (entry: RevisionEntry) => ({
  rev: entry.rev,
  version: entry.version,
  message: entry.message,
  created_at: entry.createdAt,
  version_tags: entry.versionTags,
});

const saveJson = (result: SaveResult) => ({
  address: result.address,
  repository_id: result.item.repositoryId,
  item_id: result.item.id,
  rev: result.revision.rev,
  version: result.revision.version,
  version_tag: result.versionTag ? { name: result.versionTag.name, previous_rev: result.versionTag.previousRev } : null,
  files: result.revision.files.map(fileJson),
  warnings: result.warnings,
});

// --- conditional reads ----------------------------------------------------------------------------

/** Content behind tokens must not sit in shared caches; clients revalidate with `If-None-Match`. */
const readHeaders = (etag: string) => ({ ETag: etag, 'Cache-Control': 'private, no-cache' });

function notModified(c: Context, etag: string): Response | null {
  const header = c.req.header('if-none-match');
  return header !== undefined && ifNoneMatchHit(header, etag) ? c.body(null, 304, readHeaders(etag)) : null;
}

function jsonRead(c: Context, etag: string, data: unknown): Response {
  return notModified(c, etag) ?? c.json(data, 200, readHeaders(etag));
}

/** For representations that are not one revision (search results): an ETag of the exact bytes. */
function hashedJsonRead(c: Context, data: unknown): Response {
  const text = JSON.stringify(data);
  const etag = `"${createHash('sha256').update(text).digest('base64url')}"`;
  return (
    notModified(c, etag) ??
    c.body(text, 200, { ...readHeaders(etag), 'Content-Type': 'application/json; charset=utf-8' })
  );
}

const itemLocation = (repositoryId: string, itemId: string) => `/v1/repos/${repositoryId}/items/${itemId}`;

// --- routes -----------------------------------------------------------------------------------------

export interface RestOptions {
  content: GuardedContent;
  /** Request body limit in bytes (spec §7-1: item limit + margin). */
  maxRequestBytes: number;
}

/** The `/v1` routes. Authentication (`c.var.principal`) is done by the middleware in front of them. */
export function restRoutes({ content, maxRequestBytes }: RestOptions): Hono<AuthEnv> {
  const rest = new Hono<AuthEnv>();
  rest.onError(onError);
  const store = content.content.store;
  const limit = bodyLimit({
    maxSize: maxRequestBytes,
    onError: () => problem(413, 'limit_exceeded', `the request body exceeds ${maxRequestBytes} bytes`),
  });

  // Items visible to the project: its granted repositories and public ones. Only that project's own tokens
  // may list it; anything else is the uniform 404 (it would reveal that the project exists).
  rest.get('/projects/:pid/items', (c) => {
    const principal = c.var.principal;
    let pid: string;
    try {
      pid = normalizeUuid(c.req.param('pid'));
    } catch {
      throw denied();
    }
    if (principal.kind !== 'project' || principal.projectId !== pid) throw denied();

    const kind = c.req.query('kind');
    const aliases = c.req.queries('alias');
    const tags = c.req.queries('tag');
    const attributes: Record<string, string> = {};
    for (const [key, values] of Object.entries(c.req.queries())) {
      if (key.startsWith('attr.') && key.length > 5) attributes[key.slice(5)] = values[0] as string;
    }
    const items = content.searchItems(principal, {
      ...(kind === undefined || kind === '' ? {} : { kind: kindOf(kind) }),
      ...(aliases ? { aliases } : {}),
      ...(tags ? { tags } : {}),
      ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    });
    return hashedJsonRead(c, { items: items.map(summaryJson) });
  });

  rest.get('/repos/:repo/items/:item', (c) => {
    const view = content.getItem(c.var.principal, readAddress(c));
    return jsonRead(c, view.etag, itemJson(view));
  });

  rest.get('/repos/:repo/items/:item/revisions', (c) => {
    const address = readAddress(c);
    if (address.ref.kind !== 'latest') {
      throw new ValidationError('invalid_address', 'the revision history takes the item UUID without @<ref>');
    }
    const entries = content.listRevisions(c.var.principal, address);
    // The history changes only when a revision is added, so the newest revision's ETag identifies it.
    const newest = (entries[0] as RevisionEntry).rev;
    return jsonRead(c, etagOf(address.itemId, newest), {
      address: formatAddress(address.repositoryId, address.itemId),
      revisions: entries.map(revisionJson),
    });
  });

  // `{path}` may contain `/` (e.g. `scripts/run.js`). It is decoded, then normalized: `..`, `.`, empty
  // segments, backslashes and absolute paths are rejected before anything is looked up.
  rest.get('/repos/:repo/items/:item/files/:path{.+}', (c) => {
    const address = readAddress(c);
    const path = normalizeFilePath(c.req.param('path')).display;
    const view = content.getFile(c.var.principal, address, path);
    return (
      notModified(c, view.etag) ??
      c.body(view.file.body, 200, {
        ...readHeaders(view.etag),
        'Content-Type': 'text/plain; charset=utf-8',
        // Scripts are served as text only, never as something a browser would run (spec §8).
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
      })
    );
  });

  rest.post('/repos/:repo/items', limit, async (c) => {
    const body = await jsonBody(c);
    const message = optionalString(body, 'message');
    const aliases = optionalStrings(body, 'aliases');
    const result = content.createItem(c.var.principal, {
      repositoryId: c.req.param('repo'),
      kind: kindOf(body.kind),
      files: filesOf(body),
      ...(aliases ? { aliases } : {}),
      ...(message === undefined ? {} : { message }),
    });
    return c.json(saveJson(result), 201, {
      ETag: result.etag,
      Location: itemLocation(result.item.repositoryId, result.item.id),
    });
  });

  rest.put('/repos/:repo/items/:item', limit, async (c) => {
    const key = writeKey(c);
    const body = await jsonBody(c);
    const message = optionalString(body, 'message');
    const result = content.saveItem(c.var.principal, {
      ...key,
      ifMatch: c.req.header('if-match'),
      files: filesOf(body),
      ...(message === undefined ? {} : { message }),
    });
    return c.json(saveJson(result), 200, { ETag: result.etag });
  });

  // Forks the revision `{item}[@ref]` points at into `repository_id`, by default the project's own
  // default repository.
  rest.post('/repos/:repo/items/:item/fork', limit, async (c) => {
    const source = readAddress(c);
    const body = await jsonBody(c, { emptyIsObject: true });
    const message = optionalString(body, 'message');
    const aliases = optionalStrings(body, 'aliases');
    const principal = c.var.principal;
    const target =
      optionalString(body, 'repository_id') ??
      (principal.kind === 'project' ? store.getProject(principal.projectId)?.defaultRepositoryId : undefined);
    if (target === undefined) throw denied();
    const result = content.fork(principal, {
      source,
      repositoryId: target,
      ...(aliases ? { aliases } : {}),
      ...(message === undefined ? {} : { message }),
    });
    return c.json(saveJson(result), 201, {
      ETag: result.etag,
      Location: itemLocation(result.item.repositoryId, result.item.id),
    });
  });

  rest.delete('/repos/:repo/items/:item', (c) => {
    content.deleteItem(c.var.principal, writeKey(c));
    return c.body(null, 204);
  });

  return rest;
}
