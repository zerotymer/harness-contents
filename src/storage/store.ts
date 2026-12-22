import { createHash } from 'node:crypto';
import { type Db, transaction } from './db.ts';
import { ValidationError } from './errors.ts';
import { checkRevisionSize, DEFAULT_LIMITS, type Limits, utf8Bytes } from './limits.ts';
import {
  foldKey,
  newId,
  normalizeAlias,
  normalizeFilePath,
  normalizeScriptLang,
  normalizeTag,
  normalizeUuid,
  normalizeVersionTag,
  uniqueNames,
} from './normalize.ts';

export type Visibility = 'private' | 'public';
export type ItemKind = 'skill' | 'reference' | 'guidance';
export type Access = 'read' | 'write';
export type AliasTarget = 'repository' | 'item' | 'project';

export interface Repository {
  id: string;
  visibility: Visibility;
  description: string;
  aliases: string[];
  createdAt: string;
  deletedAt: string | null;
}

export interface Project {
  id: string;
  description: string;
  defaultRepositoryId: string;
  aliases: string[];
  createdAt: string;
}

export interface Grant {
  projectId: string;
  repositoryId: string;
  access: Access;
  createdAt: string;
}

export interface ForkOrigin {
  repositoryId: string;
  itemId: string;
  rev: number;
}

export interface Item {
  id: string;
  repositoryId: string;
  kind: ItemKind;
  aliases: string[];
  forkedFrom: ForkOrigin | null;
  createdAt: string;
  deletedAt: string | null;
}

export interface RevisionFile {
  path: string;
  sha256: string;
  size: number;
  scriptLang: string | null;
}

export interface Revision {
  itemId: string;
  rev: number;
  files: RevisionFile[];
  attributes: Record<string, unknown>;
  tags: string[];
  /** Frontmatter `version` label, or null. */
  version: string | null;
  message: string;
  authorTokenId: string | null;
  createdAt: string;
}

export interface NewFile {
  path: string;
  body: string;
  scriptLang?: string | null;
}

export interface NewRevision {
  files: readonly NewFile[];
  attributes?: Record<string, unknown>;
  tags?: readonly string[];
  /** Frontmatter `version` label (already validated by the domain layer). */
  version?: string | null;
  message?: string;
  authorTokenId?: string | null;
}

/** One entry of an item's revision history (no file list). */
export interface RevisionSummary {
  rev: number;
  version: string | null;
  message: string;
  authorTokenId: string | null;
  createdAt: string;
}

export interface ItemSearch {
  /** Repositories to search. An empty list finds nothing. */
  repositoryIds: readonly string[];
  kind?: ItemKind;
  /** Every alias must match (case-insensitive). */
  aliases?: readonly string[];
  /** The latest revision must carry every tag (case-insensitive). */
  tags?: readonly string[];
  /** Also return soft-deleted items and items of soft-deleted repositories. */
  includeDeleted?: boolean;
}

export interface ItemSearchRow {
  itemId: string;
  repositoryId: string;
  kind: ItemKind;
  /** Latest revision. */
  rev: number;
  version: string | null;
  attributes: Record<string, unknown>;
}

export interface VersionTag {
  itemId: string;
  name: string;
  rev: number;
  createdAt: string;
}

export type TokenScope = 'admin' | 'project';

export interface Token {
  id: string;
  hash: string;
  scope: TokenScope;
  projectId: string | null;
  access: Access | null;
  label: string;
  source: 'issued' | 'admin_login';
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export type NewToken =
  | { scope: 'project'; hash: string; projectId: string; access: Access; label?: string; expiresAt?: string | null }
  | { scope: 'admin'; hash: string; label?: string; expiresAt: string };

export interface AuditEntry {
  id: number;
  at: string;
  tokenId: string | null;
  action: string;
  targetKind: string;
  targetId: string;
  detail: Record<string, unknown>;
}

export interface StoreOptions {
  limits?: Limits;
  /** Clock for timestamps (ISO 8601 UTC). Injected in tests. */
  now?: () => string;
}

type Row = Record<string, unknown>;

const ALIAS_TABLES: Record<AliasTarget, { table: string; column: string }> = {
  repository: { table: 'repository_aliases', column: 'repository_id' },
  item: { table: 'item_aliases', column: 'item_id' },
  project: { table: 'project_aliases', column: 'project_id' },
};

const str = (v: unknown): string => v as string;
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : (v as string));
const num = (v: unknown): number => Number(v);

function notFound(what: string, id: string): ValidationError {
  return new ValidationError('not_found', `${what} not found: ${id}`);
}

export function sha256Hex(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/**
 * Data access over SQLite. Enforces the storage-level rules of spec §4 and §7: name normalization,
 * case-insensitive uniqueness, content-addressed blobs and size limits. Business rules (frontmatter,
 * permissions, version-tag automation) belong to the domain layer.
 */
export class Store {
  readonly db: Db;
  readonly limits: Limits;
  private readonly now: () => string;

  constructor(db: Db, options: StoreOptions = {}) {
    this.db = db;
    this.limits = options.limits ?? { ...DEFAULT_LIMITS };
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private get(sql: string, ...params: (string | number | null)[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private all(sql: string, ...params: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  private run(sql: string, ...params: (string | number | null)[]): void {
    this.db.prepare(sql).run(...params);
  }

  // --- aliases -------------------------------------------------------------------------------

  /** Replaces the aliases of a target. Case-insensitive duplicates collapse to the first spelling. */
  setAliases(target: AliasTarget, id: string, aliases: readonly string[]): string[] {
    const targetId = normalizeUuid(id);
    const names = uniqueNames(aliases, normalizeAlias);
    if (names.length > this.limits.maxAliasesPerTarget) {
      throw new ValidationError('limit_exceeded', `at most ${this.limits.maxAliasesPerTarget} aliases are allowed`);
    }
    const { table, column } = ALIAS_TABLES[target];
    transaction(this.db, () => {
      this.run(`DELETE FROM ${table} WHERE ${column} = ?`, targetId);
      for (const name of names) {
        this.run(
          `INSERT INTO ${table} (${column}, alias, alias_key) VALUES (?, ?, ?)`,
          targetId,
          name.display,
          name.key,
        );
      }
    });
    return names.map((n) => n.display);
  }

  getAliases(target: AliasTarget, id: string): string[] {
    const { table, column } = ALIAS_TABLES[target];
    return this.all(`SELECT alias FROM ${table} WHERE ${column} = ? ORDER BY rowid`, normalizeUuid(id)).map((r) =>
      str(r.alias),
    );
  }

  /** Ids whose alias matches case-insensitively. Aliases may overlap, so this can return several ids. */
  findByAlias(target: AliasTarget, alias: string): string[] {
    const { table, column } = ALIAS_TABLES[target];
    return this.all(
      `SELECT DISTINCT ${column} AS id FROM ${table} WHERE alias_key = ? ORDER BY ${column}`,
      normalizeAlias(alias).key,
    ).map((r) => str(r.id));
  }

  // --- repositories --------------------------------------------------------------------------

  createRepository(
    input: { visibility?: Visibility; description?: string; aliases?: readonly string[] } = {},
  ): Repository {
    const id = newId();
    return transaction(this.db, () => {
      this.run(
        'INSERT INTO repositories (id, visibility, description, created_at) VALUES (?, ?, ?, ?)',
        id,
        input.visibility ?? 'private',
        input.description ?? '',
        this.now(),
      );
      if (input.aliases) this.setAliases('repository', id, input.aliases);
      return this.getRepository(id) as Repository;
    });
  }

  getRepository(id: string): Repository | undefined {
    const repoId = normalizeUuid(id);
    const row = this.get('SELECT * FROM repositories WHERE id = ?', repoId);
    if (!row) return undefined;
    return {
      id: str(row.id),
      visibility: str(row.visibility) as Visibility,
      description: str(row.description),
      aliases: this.getAliases('repository', repoId),
      createdAt: str(row.created_at),
      deletedAt: strOrNull(row.deleted_at),
    };
  }

  /** Ids of repositories, oldest first. Soft-deleted ones are left out unless `includeDeleted`. */
  listRepositoryIds(filter: { visibility?: Visibility; includeDeleted?: boolean } = {}): string[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.visibility) {
      where.push('visibility = ?');
      params.push(filter.visibility);
    }
    if (!filter.includeDeleted) where.push('deleted_at IS NULL');
    const sql = `SELECT id FROM repositories${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, id`;
    return this.all(sql, ...params).map((row) => str(row.id));
  }

  /** Changes visibility and/or description; omitted fields keep their value. */
  updateRepository(id: string, input: { visibility?: Visibility; description?: string }): void {
    const repoId = normalizeUuid(id);
    if (input.visibility !== undefined) {
      this.run('UPDATE repositories SET visibility = ? WHERE id = ?', input.visibility, repoId);
    }
    if (input.description !== undefined) {
      this.run('UPDATE repositories SET description = ? WHERE id = ?', input.description, repoId);
    }
  }

  setRepositoryDeleted(id: string, deleted: boolean): void {
    this.run('UPDATE repositories SET deleted_at = ? WHERE id = ?', deleted ? this.now() : null, normalizeUuid(id));
  }

  // --- projects & grants ---------------------------------------------------------------------

  createProject(input: { defaultRepositoryId: string; description?: string; aliases?: readonly string[] }): Project {
    const id = newId();
    const repoId = normalizeUuid(input.defaultRepositoryId);
    return transaction(this.db, () => {
      if (!this.getRepository(repoId)) throw notFound('repository', repoId);
      this.run(
        'INSERT INTO projects (id, description, default_repository_id, created_at) VALUES (?, ?, ?, ?)',
        id,
        input.description ?? '',
        repoId,
        this.now(),
      );
      if (input.aliases) this.setAliases('project', id, input.aliases);
      return this.getProject(id) as Project;
    });
  }

  getProject(id: string): Project | undefined {
    const projectId = normalizeUuid(id);
    const row = this.get('SELECT * FROM projects WHERE id = ?', projectId);
    if (!row) return undefined;
    return {
      id: str(row.id),
      description: str(row.description),
      defaultRepositoryId: str(row.default_repository_id),
      aliases: this.getAliases('project', projectId),
      createdAt: str(row.created_at),
    };
  }

  /** Ids of all projects, oldest first. */
  listProjectIds(): string[] {
    return this.all('SELECT id FROM projects ORDER BY created_at, id').map((row) => str(row.id));
  }

  updateProject(id: string, input: { description?: string }): void {
    if (input.description !== undefined) {
      this.run('UPDATE projects SET description = ? WHERE id = ?', input.description, normalizeUuid(id));
    }
  }

  /** Creates or updates the grant of a repository to a project. */
  setGrant(projectId: string, repositoryId: string, access: Access): Grant {
    const p = normalizeUuid(projectId);
    const r = normalizeUuid(repositoryId);
    this.run(
      `INSERT INTO grants (project_id, repository_id, access, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id, repository_id) DO UPDATE SET access = excluded.access`,
      p,
      r,
      access,
      this.now(),
    );
    return this.listGrants(p).find((g) => g.repositoryId === r) as Grant;
  }

  removeGrant(projectId: string, repositoryId: string): void {
    this.run(
      'DELETE FROM grants WHERE project_id = ? AND repository_id = ?',
      normalizeUuid(projectId),
      normalizeUuid(repositoryId),
    );
  }

  listGrants(projectId: string): Grant[] {
    return this.listAllGrants({ projectId });
  }

  /** Grants, optionally narrowed to one project and/or one repository. */
  listAllGrants(filter: { projectId?: string; repositoryId?: string } = {}): Grant[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.projectId !== undefined) {
      where.push('project_id = ?');
      params.push(normalizeUuid(filter.projectId));
    }
    if (filter.repositoryId !== undefined) {
      where.push('repository_id = ?');
      params.push(normalizeUuid(filter.repositoryId));
    }
    const sql = `SELECT * FROM grants${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, project_id, repository_id`;
    return this.all(sql, ...params).map((row) => ({
      projectId: str(row.project_id),
      repositoryId: str(row.repository_id),
      access: str(row.access) as Access,
      createdAt: str(row.created_at),
    }));
  }

  // --- items ---------------------------------------------------------------------------------

  createItem(input: {
    repositoryId: string;
    kind: ItemKind;
    aliases?: readonly string[];
    forkedFrom?: ForkOrigin | null;
  }): Item {
    const id = newId();
    const repoId = normalizeUuid(input.repositoryId);
    const fork = input.forkedFrom
      ? {
          repositoryId: normalizeUuid(input.forkedFrom.repositoryId),
          itemId: normalizeUuid(input.forkedFrom.itemId),
          rev: input.forkedFrom.rev,
        }
      : null;
    return transaction(this.db, () => {
      if (!this.getRepository(repoId)) throw notFound('repository', repoId);
      this.run(
        `INSERT INTO items (id, repository_id, kind, forked_from_repository_id, forked_from_item_id, forked_from_rev, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        repoId,
        input.kind,
        fork?.repositoryId ?? null,
        fork?.itemId ?? null,
        fork?.rev ?? null,
        this.now(),
      );
      if (input.aliases) this.setAliases('item', id, input.aliases);
      return this.getItem(id) as Item;
    });
  }

  getItem(id: string): Item | undefined {
    const itemId = normalizeUuid(id);
    const row = this.get('SELECT * FROM items WHERE id = ?', itemId);
    if (!row) return undefined;
    return {
      id: str(row.id),
      repositoryId: str(row.repository_id),
      kind: str(row.kind) as ItemKind,
      aliases: this.getAliases('item', itemId),
      forkedFrom:
        row.forked_from_item_id === null
          ? null
          : {
              repositoryId: str(row.forked_from_repository_id),
              itemId: str(row.forked_from_item_id),
              rev: num(row.forked_from_rev),
            },
      createdAt: str(row.created_at),
      deletedAt: strOrNull(row.deleted_at),
    };
  }

  /** Soft-deleted items (not items that are hidden only because their repository is deleted), newest first. */
  listDeletedItems(): Item[] {
    return this.all('SELECT id FROM items WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id').map(
      (row) => this.getItem(str(row.id)) as Item,
    );
  }

  setItemDeleted(id: string, deleted: boolean): void {
    this.run('UPDATE items SET deleted_at = ? WHERE id = ?', deleted ? this.now() : null, normalizeUuid(id));
  }

  // --- blobs ---------------------------------------------------------------------------------

  /** Stores a text body under its sha256. Identical bodies are stored once. */
  putBlob(body: string): { sha256: string; size: number } {
    if (!body.isWellFormed()) throw new ValidationError('invalid_text', 'body is not valid UTF-8 text');
    const sha256 = sha256Hex(body);
    const size = utf8Bytes(body);
    this.run('INSERT OR IGNORE INTO blobs (sha256, size, body) VALUES (?, ?, ?)', sha256, size, body);
    return { sha256, size };
  }

  getBlob(sha256: string): string | undefined {
    const row = this.get('SELECT body FROM blobs WHERE sha256 = ?', sha256.toLowerCase());
    return row ? str(row.body) : undefined;
  }

  // --- revisions -----------------------------------------------------------------------------

  latestRev(itemId: string): number | undefined {
    const row = this.get('SELECT MAX(rev) AS rev FROM revisions WHERE item_id = ?', normalizeUuid(itemId));
    return row?.rev === null || row?.rev === undefined ? undefined : num(row.rev);
  }

  /**
   * Appends the next revision of an item. Validates file paths (case-insensitively unique), script
   * languages, tags and size limits. Returns the revision and warnings for large files.
   */
  addRevision(itemId: string, input: NewRevision): { revision: Revision; warnings: string[] } {
    const id = normalizeUuid(itemId);
    const seen = new Set<string>();
    const files = input.files.map((file) => {
      const path = normalizeFilePath(file.path);
      if (seen.has(path.key)) {
        throw new ValidationError('duplicate_path', `two files differ only in case or are repeated: ${path.display}`);
      }
      seen.add(path.key);
      const scriptLang = file.scriptLang ? normalizeScriptLang(file.scriptLang) : null;
      return { path, body: file.body, scriptLang };
    });
    if (files.length === 0) throw new ValidationError('empty_revision', 'a revision needs at least one file');
    const warnings = checkRevisionSize(
      files.map((f) => ({ path: f.path.display, body: f.body })),
      this.limits,
    );
    const tags = uniqueNames(input.tags ?? [], normalizeTag);
    if (tags.length > this.limits.maxTagsPerItem) {
      throw new ValidationError('limit_exceeded', `at most ${this.limits.maxTagsPerItem} tags are allowed`);
    }
    const attributes = JSON.stringify(input.attributes ?? {});

    const rev = transaction(this.db, () => {
      if (!this.getItem(id)) throw notFound('item', id);
      const next = (this.latestRev(id) ?? 0) + 1;
      this.run(
        'INSERT INTO revisions (item_id, rev, attributes, version, message, author_token_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id,
        next,
        attributes,
        input.version ?? null,
        input.message ?? '',
        input.authorTokenId ?? null,
        this.now(),
      );
      for (const file of files) {
        const blob = this.putBlob(file.body);
        this.run(
          'INSERT INTO revision_files (item_id, rev, path, path_key, sha256, size, script_lang) VALUES (?, ?, ?, ?, ?, ?, ?)',
          id,
          next,
          file.path.display,
          file.path.key,
          blob.sha256,
          blob.size,
          file.scriptLang,
        );
      }
      for (const tag of tags) {
        this.run(
          'INSERT INTO revision_tags (item_id, rev, tag, tag_key) VALUES (?, ?, ?, ?)',
          id,
          next,
          tag.display,
          tag.key,
        );
      }
      return next;
    });
    return { revision: this.getRevision(id, rev) as Revision, warnings };
  }

  /** A revision by number, or the latest when `rev` is omitted. */
  getRevision(itemId: string, rev?: number): Revision | undefined {
    const id = normalizeUuid(itemId);
    const target = rev ?? this.latestRev(id);
    if (target === undefined) return undefined;
    const row = this.get('SELECT * FROM revisions WHERE item_id = ? AND rev = ?', id, target);
    if (!row) return undefined;
    const files = this.all(
      'SELECT path, sha256, size, script_lang FROM revision_files WHERE item_id = ? AND rev = ? ORDER BY path_key',
      id,
      target,
    ).map((f) => ({
      path: str(f.path),
      sha256: str(f.sha256),
      size: num(f.size),
      scriptLang: strOrNull(f.script_lang),
    }));
    const tags = this.all('SELECT tag FROM revision_tags WHERE item_id = ? AND rev = ? ORDER BY rowid', id, target).map(
      (t) => str(t.tag),
    );
    return {
      itemId: id,
      rev: target,
      files,
      attributes: JSON.parse(str(row.attributes)) as Record<string, unknown>,
      tags,
      version: strOrNull(row.version),
      message: str(row.message),
      authorTokenId: strOrNull(row.author_token_id),
      createdAt: str(row.created_at),
    };
  }

  /** Revision history of an item, newest first. */
  listRevisions(itemId: string): RevisionSummary[] {
    return this.all(
      'SELECT rev, version, message, author_token_id, created_at FROM revisions WHERE item_id = ? ORDER BY rev DESC',
      normalizeUuid(itemId),
    ).map((row) => ({
      rev: num(row.rev),
      version: strOrNull(row.version),
      message: str(row.message),
      authorTokenId: strOrNull(row.author_token_id),
      createdAt: str(row.created_at),
    }));
  }

  /**
   * Items of the given repositories with their latest revision, filtered by kind, aliases and tags
   * (all case-insensitive, all must match). Attribute filters are applied by the domain layer.
   */
  searchItems(query: ItemSearch): ItemSearchRow[] {
    if (query.repositoryIds.length === 0) return [];
    const repoIds = [...new Set(query.repositoryIds.map(normalizeUuid))];
    const where: string[] = [`i.repository_id IN (${repoIds.map(() => '?').join(', ')})`];
    const params: (string | number)[] = [...repoIds];
    if (!query.includeDeleted) where.push('i.deleted_at IS NULL', 'p.deleted_at IS NULL');
    if (query.kind) {
      where.push('i.kind = ?');
      params.push(query.kind);
    }
    for (const alias of query.aliases ?? []) {
      where.push('EXISTS (SELECT 1 FROM item_aliases a WHERE a.item_id = i.id AND a.alias_key = ?)');
      params.push(normalizeAlias(alias).key);
    }
    for (const tag of query.tags ?? []) {
      where.push('EXISTS (SELECT 1 FROM revision_tags t WHERE t.item_id = i.id AND t.rev = r.rev AND t.tag_key = ?)');
      params.push(normalizeTag(tag).key);
    }
    return this.all(
      `SELECT i.id, i.repository_id, i.kind, r.rev, r.version, r.attributes
       FROM items i
       JOIN repositories p ON p.id = i.repository_id
       JOIN revisions r ON r.item_id = i.id AND r.rev = (SELECT MAX(rev) FROM revisions WHERE item_id = i.id)
       WHERE ${where.join(' AND ')}
       ORDER BY i.repository_id, i.created_at, i.id`,
      ...params,
    ).map((row) => ({
      itemId: str(row.id),
      repositoryId: str(row.repository_id),
      kind: str(row.kind) as ItemKind,
      rev: num(row.rev),
      version: strOrNull(row.version),
      attributes: JSON.parse(str(row.attributes)) as Record<string, unknown>,
    }));
  }

  /** Reads one file of a revision by path (case-insensitive). */
  getRevisionFile(itemId: string, rev: number, path: string): (RevisionFile & { body: string }) | undefined {
    const row = this.get(
      `SELECT f.path, f.sha256, f.size, f.script_lang, b.body FROM revision_files f JOIN blobs b ON b.sha256 = f.sha256
       WHERE f.item_id = ? AND f.rev = ? AND f.path_key = ?`,
      normalizeUuid(itemId),
      rev,
      normalizeFilePath(path).key,
    );
    if (!row) return undefined;
    return {
      path: str(row.path),
      sha256: str(row.sha256),
      size: num(row.size),
      scriptLang: strOrNull(row.script_lang),
      body: str(row.body),
    };
  }

  /** Item ids whose given revision carries the tag (case-insensitive). */
  findItemsByTag(tag: string): { itemId: string; rev: number }[] {
    return this.all(
      'SELECT item_id, rev FROM revision_tags WHERE tag_key = ? ORDER BY item_id, rev',
      normalizeTag(tag).key,
    ).map((r) => ({ itemId: str(r.item_id), rev: num(r.rev) }));
  }

  // --- version tags --------------------------------------------------------------------------

  /**
   * Points a version tag at a revision, creating it or moving it (docker-tag style, spec §4-2). A moved tag
   * keeps its `createdAt` and takes the new spelling of its name. Revision numbers are the immutable refs.
   */
  setVersionTag(itemId: string, name: string, rev: number): VersionTag {
    const id = normalizeUuid(itemId);
    const tag = normalizeVersionTag(name);
    return transaction(this.db, () => {
      if (!this.get('SELECT 1 AS ok FROM revisions WHERE item_id = ? AND rev = ?', id, rev)) {
        throw notFound('revision', `${id}@${rev}`);
      }
      this.run(
        `INSERT INTO version_tags (item_id, name, name_key, rev, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (item_id, name_key) DO UPDATE SET name = excluded.name, rev = excluded.rev`,
        id,
        tag.display,
        tag.key,
        rev,
        this.now(),
      );
      return this.getVersionTag(id, tag.display) as VersionTag;
    });
  }

  getVersionTag(itemId: string, name: string): VersionTag | undefined {
    const row = this.get(
      'SELECT * FROM version_tags WHERE item_id = ? AND name_key = ?',
      normalizeUuid(itemId),
      foldKey(name.normalize('NFC').trim()),
    );
    if (!row) return undefined;
    return { itemId: str(row.item_id), name: str(row.name), rev: num(row.rev), createdAt: str(row.created_at) };
  }

  listVersionTags(itemId: string): VersionTag[] {
    return this.all('SELECT * FROM version_tags WHERE item_id = ? ORDER BY rev, name_key', normalizeUuid(itemId)).map(
      (row) => ({
        itemId: str(row.item_id),
        name: str(row.name),
        rev: num(row.rev),
        createdAt: str(row.created_at),
      }),
    );
  }

  // --- tokens --------------------------------------------------------------------------------

  /** Stores a token record. Only the hash is stored; the caller generates and hashes the token value. */
  createToken(input: NewToken): Token {
    const id = newId();
    const isProject = input.scope === 'project';
    this.run(
      `INSERT INTO tokens (id, hash, scope, project_id, access, label, source, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.hash,
      input.scope,
      isProject ? normalizeUuid(input.projectId) : null,
      isProject ? input.access : null,
      input.label ?? '',
      isProject ? 'issued' : 'admin_login',
      this.now(),
      input.expiresAt ?? null,
    );
    return this.getToken(id) as Token;
  }

  private toToken(row: Row): Token {
    return {
      id: str(row.id),
      hash: str(row.hash),
      scope: str(row.scope) as TokenScope,
      projectId: strOrNull(row.project_id),
      access: strOrNull(row.access) as Access | null,
      label: str(row.label),
      source: str(row.source) as Token['source'],
      createdAt: str(row.created_at),
      expiresAt: strOrNull(row.expires_at),
      revokedAt: strOrNull(row.revoked_at),
      lastUsedAt: strOrNull(row.last_used_at),
    };
  }

  getToken(id: string): Token | undefined {
    const row = this.get('SELECT * FROM tokens WHERE id = ?', normalizeUuid(id));
    return row ? this.toToken(row) : undefined;
  }

  getTokenByHash(hash: string): Token | undefined {
    const row = this.get('SELECT * FROM tokens WHERE hash = ?', hash);
    return row ? this.toToken(row) : undefined;
  }

  listTokens(projectId?: string): Token[] {
    const rows = projectId
      ? this.all('SELECT * FROM tokens WHERE project_id = ? ORDER BY created_at', normalizeUuid(projectId))
      : this.all('SELECT * FROM tokens ORDER BY created_at');
    return rows.map((row) => this.toToken(row));
  }

  revokeToken(id: string): void {
    this.run('UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', this.now(), normalizeUuid(id));
  }

  /** Revokes every admin token (used at server start, spec §5-1). */
  revokeAllAdminTokens(): void {
    this.run("UPDATE tokens SET revoked_at = ? WHERE scope = 'admin' AND revoked_at IS NULL", this.now());
  }

  touchToken(id: string): void {
    this.run('UPDATE tokens SET last_used_at = ? WHERE id = ?', this.now(), normalizeUuid(id));
  }

  // --- audit ---------------------------------------------------------------------------------

  /** Appends an audit record. Never pass bodies or token values in `detail`. */
  appendAudit(input: {
    tokenId: string | null;
    action: string;
    targetKind: string;
    targetId: string;
    detail?: Record<string, unknown>;
  }): void {
    this.run(
      'INSERT INTO audit (at, token_id, action, target_kind, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)',
      this.now(),
      input.tokenId,
      input.action,
      input.targetKind,
      input.targetId,
      JSON.stringify(input.detail ?? {}),
    );
  }

  listAudit(limit = 100): AuditEntry[] {
    return this.all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', limit).map((row) => ({
      id: num(row.id),
      at: str(row.at),
      tokenId: strOrNull(row.token_id),
      action: str(row.action),
      targetKind: str(row.target_kind),
      targetId: str(row.target_id),
      detail: JSON.parse(str(row.detail)) as Record<string, unknown>,
    }));
  }
}
