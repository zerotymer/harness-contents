import { transaction } from '../storage/db.ts';
import { ValidationError } from '../storage/errors.ts';
import {
  foldKey,
  normalizeAlias,
  normalizeFilePath,
  normalizeUuid,
  normalizeVersionTag,
} from '../storage/normalize.ts';
import type {
  ForkOrigin,
  Item,
  ItemKind,
  NewFile,
  Revision,
  RevisionFile,
  RevisionSummary,
  Store,
  VersionTag,
} from '../storage/store.ts';
import { type Address, formatAddress, parseAddress, parseRef, type Ref } from './address.ts';
import { etagOf, ifMatchSatisfied } from './etag.ts';
import { parseFrontmatter } from './frontmatter.ts';

export const ITEM_KINDS: readonly ItemKind[] = ['skill', 'reference', 'guidance'];

/** A file as submitted by a client. `scriptLang` omitted means "infer from the extension"; null means none. */
export interface FileInput {
  path: string;
  body: string;
  scriptLang?: string | null;
}

export interface ItemKey {
  repositoryId: string;
  itemId: string;
}

export interface ReadOptions {
  /** Admin only (spec §4-2): also resolve soft-deleted items and items of soft-deleted repositories. */
  includeDeleted?: boolean;
}

export interface WriteMeta {
  message?: string;
  authorTokenId?: string | null;
}

export interface SaveResult {
  item: Item;
  revision: Revision;
  /** `<repo>/<item>@<rev>` of the new revision. */
  address: string;
  etag: string;
  /** The version tag this save pointed at the new revision (from frontmatter `version`), or null. */
  versionTag: VersionTagChange | null;
  /** Non-fatal notices, e.g. files above the warning size. */
  warnings: string[];
}

/** A version tag set by a save. `previousRev` is where it pointed before (null if it is new). */
export interface VersionTagChange {
  name: string;
  previousRev: number | null;
}

export interface ItemView {
  item: Item;
  revision: Revision;
  /** `<repo>/<item>` (always the newest). */
  address: string;
  /** `<repo>/<item>@<rev>` of the revision that was read. */
  resolvedAddress: string;
  etag: string;
  versionTags: VersionTag[];
}

export interface FileView {
  item: Item;
  rev: number;
  file: RevisionFile & { body: string };
  etag: string;
}

export interface RevisionEntry extends RevisionSummary {
  versionTags: string[];
}

export interface ItemQuery {
  /** The repositories the caller may read (decided by the permission layer). */
  repositoryIds: readonly string[];
  kind?: ItemKind;
  aliases?: readonly string[];
  tags?: readonly string[];
  /** `attr.<key>=<value>` filters; all must match. `version` matches the fixed attribute. */
  attributes?: Readonly<Record<string, string>>;
  includeDeleted?: boolean;
}

export interface ItemSummary {
  address: string;
  repositoryId: string;
  itemId: string;
  kind: ItemKind;
  rev: number;
  version: string | null;
  aliases: string[];
}

export interface ForkStatus {
  origin: ForkOrigin;
  /** Newest revision of the origin, or null when it is deleted or gone. */
  originLatestRev: number | null;
  originDeleted: boolean;
  /** How many revisions the origin has gained since the fork's base revision. */
  behind: number;
}

/** Content checked and split into what a revision stores. */
interface PreparedContent {
  files: NewFile[];
  attributes: Record<string, unknown>;
  tags: string[];
  version: string | null;
  /** A skill's frontmatter `name`, registered as an alias. */
  skillName: string | null;
}

const SCRIPT_LANGS: Record<string, string> = {
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  py: 'py',
  sh: 'sh',
  bash: 'sh',
  zsh: 'zsh',
  ps1: 'ps1',
  psm1: 'ps1',
  bat: 'bat',
  cmd: 'bat',
  rb: 'rb',
  pl: 'pl',
  lua: 'lua',
  php: 'php',
  r: 'r',
  sql: 'sql',
  go: 'go',
  rs: 'rs',
  java: 'java',
  kt: 'kt',
  swift: 'swift',
  cs: 'cs',
};

/** Script language from the file extension (`scripts/run.js` → `js`), or null for documents and unknown types. */
export function inferScriptLang(path: string): string | null {
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return SCRIPT_LANGS[name.slice(dot + 1).toLowerCase()] ?? null;
}

function notFound(): ValidationError {
  // One message for every case so callers cannot tell "missing" from "elsewhere" or "deleted" (spec §5).
  return new ValidationError('not_found', 'item not found');
}

function isMarkdown(path: string): boolean {
  return /\.md$/i.test(path);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function matchesAttribute(value: unknown, want: string): boolean {
  if (Array.isArray(value)) return value.some((entry) => matchesAttribute(entry, want));
  if (value === null || typeof value === 'object') return false;
  return String(value) === want;
}

/**
 * Content domain (spec §4): items, revisions, version tags, attributes, search, soft delete and forks.
 * Independent of the entry point; permission checks happen before these calls (the caller passes the
 * repositories it may read, and checks write access itself).
 */
export class ContentService {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  // --- content rules -------------------------------------------------------------------------

  /** Validates the files of a revision for its kind and extracts frontmatter attributes. */
  prepare(kind: ItemKind, files: readonly FileInput[]): PreparedContent {
    if (!ITEM_KINDS.includes(kind)) throw new ValidationError('invalid_kind', `unknown item kind: "${kind}"`);
    const prepared: NewFile[] = files.map((file) => ({
      path: file.path,
      body: file.body,
      scriptLang: file.scriptLang === undefined ? inferScriptLang(file.path) : file.scriptLang,
    }));

    let document: NewFile | undefined;
    if (kind === 'skill') {
      document = prepared.find((file) => normalizeFilePath(file.path).key === 'skill.md');
      if (!document) throw new ValidationError('skill_md_required', 'a skill needs a SKILL.md at its root');
    } else {
      if (prepared.length !== 1 || !isMarkdown((prepared[0] as NewFile).path)) {
        throw new ValidationError('invalid_document', `a ${kind} is exactly one .md file`);
      }
      document = prepared[0] as NewFile;
    }
    document.scriptLang = null;

    const frontmatter = parseFrontmatter(document.body, this.store.limits.maxFrontmatterBytes);
    let skillName: string | null = null;
    if (kind === 'skill') {
      const { name, description } = frontmatter.attributes;
      if (!nonEmptyString(name) || !nonEmptyString(description)) {
        throw new ValidationError('invalid_skill', 'SKILL.md frontmatter needs non-empty "name" and "description"');
      }
      skillName = normalizeAlias(name).display;
    }
    const version = frontmatter.version === null ? null : normalizeVersionTag(frontmatter.version).display;
    return { files: prepared, attributes: frontmatter.attributes, tags: frontmatter.tags, version, skillName };
  }

  /**
   * Appends a revision and applies the version-tag and alias automation, atomically. Like a docker push, a
   * revision whose frontmatter has `version: X` points tag `X` at itself, creating or moving the tag; the
   * revision number stays the immutable ref.
   */
  private writeRevision(item: Item, content: PreparedContent, meta: WriteMeta): SaveResult {
    return transaction(this.store.db, () => {
      const { revision, warnings } = this.store.addRevision(item.id, {
        files: content.files,
        attributes: content.attributes,
        tags: content.tags,
        version: content.version,
        message: meta.message ?? '',
        authorTokenId: meta.authorTokenId ?? null,
      });
      let versionTag: VersionTagChange | null = null;
      if (content.version !== null) {
        const before = this.store.getVersionTag(item.id, content.version);
        const tag = this.store.setVersionTag(item.id, content.version, revision.rev);
        versionTag = { name: tag.name, previousRev: before?.rev ?? null };
      }
      if (content.skillName !== null) {
        const aliases = this.store.getAliases('item', item.id);
        const key = foldKey(content.skillName);
        if (!aliases.some((alias) => foldKey(alias) === key)) {
          this.store.setAliases('item', item.id, [...aliases, content.skillName]);
        }
      }
      const saved = this.store.getItem(item.id) as Item;
      return {
        item: saved,
        revision,
        address: formatAddress(saved.repositoryId, saved.id, revision.rev),
        etag: etagOf(saved.id, revision.rev),
        versionTag,
        warnings,
      };
    });
  }

  // --- lookup --------------------------------------------------------------------------------

  /** The item if it exists in that repository and is visible (not deleted, unless `includeDeleted`). */
  private findItem(key: ItemKey, options: ReadOptions = {}): Item {
    const item = this.store.getItem(key.itemId);
    if (!item || item.repositoryId !== normalizeUuid(key.repositoryId)) throw notFound();
    if (!options.includeDeleted) {
      if (item.deletedAt !== null) throw notFound();
      if (this.store.getRepository(item.repositoryId)?.deletedAt !== null) throw notFound();
    }
    return item;
  }

  private writableRepository(repositoryId: string): string {
    const repo = this.store.getRepository(repositoryId);
    if (!repo || repo.deletedAt !== null) throw new ValidationError('not_found', 'repository not found');
    return repo.id;
  }

  /** The revision number a ref points at. */
  resolveRef(itemId: string, ref: Ref): number {
    if (ref.kind === 'latest') {
      const rev = this.store.latestRev(itemId);
      if (rev === undefined) throw notFound();
      return rev;
    }
    if (ref.kind === 'rev') {
      if (!this.store.getRevision(itemId, ref.rev)) throw new ValidationError('not_found', 'revision not found');
      return ref.rev;
    }
    const tag = this.store.getVersionTag(itemId, ref.name);
    if (!tag) throw new ValidationError('not_found', 'version tag not found');
    return tag.rev;
  }

  private resolve(address: string | Address, options: ReadOptions): { item: Item; rev: number } {
    const parsed = typeof address === 'string' ? parseAddress(address) : address;
    const item = this.findItem(parsed, options);
    return { item, rev: this.resolveRef(item.id, parsed.ref) };
  }

  // --- reads ---------------------------------------------------------------------------------

  /** Metadata and file list of the revision an address points at (default `latest`). */
  getItem(address: string | Address, options: ReadOptions = {}): ItemView {
    const { item, rev } = this.resolve(address, options);
    return {
      item,
      revision: this.store.getRevision(item.id, rev) as Revision,
      address: formatAddress(item.repositoryId, item.id),
      resolvedAddress: formatAddress(item.repositoryId, item.id, rev),
      etag: etagOf(item.id, rev),
      versionTags: this.store.listVersionTags(item.id),
    };
  }

  /** One file body of the revision an address points at. Paths compare case-insensitively. */
  getFile(address: string | Address, path: string, options: ReadOptions = {}): FileView {
    const { item, rev } = this.resolve(address, options);
    const file = this.store.getRevisionFile(item.id, rev, path);
    if (!file) throw new ValidationError('not_found', 'file not found');
    return { item, rev, file, etag: etagOf(item.id, rev) };
  }

  /** Revision history, newest first, with the version tags of each revision. */
  listRevisions(key: ItemKey, options: ReadOptions = {}): RevisionEntry[] {
    const item = this.findItem(key, options);
    const tags = new Map<number, string[]>();
    for (const tag of this.store.listVersionTags(item.id)) tags.set(tag.rev, [...(tags.get(tag.rev) ?? []), tag.name]);
    return this.store.listRevisions(item.id).map((entry) => ({ ...entry, versionTags: tags.get(entry.rev) ?? [] }));
  }

  /**
   * Search by alias, `tags`, kind and attributes over the latest revisions (spec §4-1). No full-text
   * search. Deleted items are left out unless `includeDeleted`.
   */
  searchItems(query: ItemQuery): ItemSummary[] {
    const rows = this.store.searchItems({
      repositoryIds: query.repositoryIds,
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.aliases ? { aliases: query.aliases } : {}),
      ...(query.tags ? { tags: query.tags } : {}),
      ...(query.includeDeleted ? { includeDeleted: true } : {}),
    });
    const filters = Object.entries(query.attributes ?? {});
    return rows
      .filter((row) =>
        filters.every(([key, want]) =>
          key === 'version'
            ? row.version !== null && foldKey(row.version) === foldKey(want.normalize('NFC').trim())
            : Object.hasOwn(row.attributes, key) && matchesAttribute(row.attributes[key], want),
        ),
      )
      .map((row) => ({
        address: formatAddress(row.repositoryId, row.itemId),
        repositoryId: row.repositoryId,
        itemId: row.itemId,
        kind: row.kind,
        rev: row.rev,
        version: row.version,
        aliases: this.store.getAliases('item', row.itemId),
      }));
  }

  // --- writes --------------------------------------------------------------------------------

  /** Creates an item with its first revision (a new UUID is issued). */
  createItem(
    input: {
      repositoryId: string;
      kind: ItemKind;
      files: readonly FileInput[];
      aliases?: readonly string[];
    } & WriteMeta,
  ): SaveResult {
    const content = this.prepare(input.kind, input.files);
    return transaction(this.store.db, () => {
      const repositoryId = this.writableRepository(input.repositoryId);
      const item = this.store.createItem({ repositoryId, kind: input.kind, aliases: input.aliases ?? [] });
      return this.writeRevision(item, content, input);
    });
  }

  private checkIfMatch(item: Item, ifMatch: string | null | undefined): void {
    if (ifMatch === undefined || ifMatch === null || ifMatch.trim() === '') {
      throw new ValidationError(
        'precondition_required',
        'If-Match with the ETag of the revision you edited is required',
      );
    }
    const latest = this.store.latestRev(item.id) as number;
    if (!ifMatchSatisfied(ifMatch, etagOf(item.id, latest))) {
      throw new ValidationError('precondition_failed', 'the item has changed since that revision; reload and retry');
    }
  }

  /** Saves a new revision (a complete file set). Requires `If-Match` with the ETag of the latest revision. */
  saveItem(
    input: ItemKey & { ifMatch: string | null | undefined; files: readonly FileInput[] } & WriteMeta,
  ): SaveResult {
    return transaction(this.store.db, () => {
      const item = this.findItem(input);
      this.checkIfMatch(item, input.ifMatch);
      return this.writeRevision(item, this.prepare(item.kind, input.files), input);
    });
  }

  /** Reverts by creating a new revision with the content of an earlier one (spec §4-2). */
  revertItem(input: ItemKey & { ifMatch: string | null | undefined; to: string | Ref } & WriteMeta): SaveResult {
    return transaction(this.store.db, () => {
      const item = this.findItem(input);
      this.checkIfMatch(item, input.ifMatch);
      const rev = this.resolveRef(item.id, typeof input.to === 'string' ? parseRef(input.to) : input.to);
      const files = this.snapshotFiles(item.id, rev);
      return this.writeRevision(item, this.prepare(item.kind, files), {
        ...input,
        message: input.message ?? `revert to revision ${rev}`,
      });
    });
  }

  private snapshotFiles(itemId: string, rev: number): FileInput[] {
    const revision = this.store.getRevision(itemId, rev) as Revision;
    return revision.files.map((file) => ({
      path: file.path,
      body: this.store.getBlob(file.sha256) as string,
      scriptLang: file.scriptLang,
    }));
  }

  /** Replaces the aliases of an item. A skill keeps its current `name` as an alias. */
  setItemAliases(input: ItemKey & { aliases: readonly string[] }): string[] {
    return transaction(this.store.db, () => {
      const item = this.findItem(input);
      const aliases = [...input.aliases];
      if (item.kind === 'skill') {
        const name = this.store.getRevision(item.id)?.attributes.name;
        if (nonEmptyString(name)) aliases.push(name);
      }
      return this.store.setAliases('item', item.id, aliases);
    });
  }

  /** Soft delete: the item leaves listings and search; only `includeDeleted` reads still see it. */
  deleteItem(key: ItemKey): void {
    const item = this.findItem(key);
    this.store.setItemDeleted(item.id, true);
  }

  /** Restores a soft-deleted item (admin). */
  restoreItem(key: ItemKey): void {
    const item = this.findItem(key, { includeDeleted: true });
    if (item.deletedAt !== null) this.store.setItemDeleted(item.id, false);
  }

  /**
   * Forks the revision an address points at into another (or the same) repository: a new item with a new
   * UUID whose first revision has the same files, recording `forked_from` (spec §4-3).
   */
  fork(input: { source: string | Address; repositoryId: string; aliases?: readonly string[] } & WriteMeta): SaveResult {
    return transaction(this.store.db, () => {
      const { item: source, rev } = this.resolve(input.source, {});
      const content = this.prepare(source.kind, this.snapshotFiles(source.id, rev));
      const repositoryId = this.writableRepository(input.repositoryId);
      const item = this.store.createItem({
        repositoryId,
        kind: source.kind,
        aliases: input.aliases ?? source.aliases,
        forkedFrom: { repositoryId: source.repositoryId, itemId: source.id, rev },
      });
      return this.writeRevision(item, content, {
        ...input,
        message: input.message ?? `fork of ${formatAddress(source.repositoryId, source.id, rev)}`,
      });
    });
  }

  /** For a fork: whether its origin has newer revisions (a human decides whether to update). Null if not a fork. */
  forkStatus(key: ItemKey, options: ReadOptions = {}): ForkStatus | null {
    const item = this.findItem(key, options);
    if (!item.forkedFrom) return null;
    const origin = this.store.getItem(item.forkedFrom.itemId);
    const originDeleted =
      !origin || origin.deletedAt !== null || this.store.getRepository(origin.repositoryId)?.deletedAt !== null;
    const originLatestRev = originDeleted ? null : (this.store.latestRev(item.forkedFrom.itemId) ?? null);
    return {
      origin: item.forkedFrom,
      originLatestRev,
      originDeleted,
      behind: originLatestRev === null ? 0 : Math.max(0, originLatestRev - item.forkedFrom.rev),
    };
  }
}
