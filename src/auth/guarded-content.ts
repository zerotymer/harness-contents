import type { Ref } from '../domain/address.ts';
import { type Address, parseAddress } from '../domain/address.ts';
import type {
  ContentService,
  FileInput,
  FileView,
  ForkStatus,
  ItemKey,
  ItemQuery,
  ItemSummary,
  ItemView,
  ReadOptions,
  RevisionEntry,
  SaveResult,
} from '../domain/items.ts';
import { transaction } from '../storage/db.ts';
import { normalizeUuid } from '../storage/normalize.ts';
import type { ItemKind } from '../storage/store.ts';
import type { AccessControl } from './permissions.ts';
import { type Principal, requireAdmin } from './tokens.ts';

const tokenIdOf = (principal: Principal): string | null => (principal.kind === 'anonymous' ? null : principal.tokenId);

/** `includeDeleted` is honoured for the admin only (spec §4-2). */
function readOptions(principal: Principal, options: ReadOptions): ReadOptions {
  return principal.kind === 'admin' && options.includeDeleted ? { includeDeleted: true } : {};
}

function itemRef(key: ItemKey): { item: { id: string; repositoryId: string } } {
  return { item: { id: normalizeUuid(key.itemId), repositoryId: normalizeUuid(key.repositoryId) } };
}

function toAddress(address: string | Address): Address {
  return typeof address === 'string' ? parseAddress(address) : address;
}

/**
 * The content operations every entry point (REST, MCP, web UI API) calls: the permission check of spec §5
 * in front of `ContentService`, and an audit record after every write (never bodies or token values).
 * Denials throw the same `not_found` as missing targets.
 */
export class GuardedContent {
  readonly content: ContentService;
  readonly access: AccessControl;

  constructor(content: ContentService, access: AccessControl) {
    this.content = content;
    this.access = access;
  }

  private get store() {
    return this.content.store;
  }

  private audit(
    principal: Principal,
    action: string,
    result: { item: { id: string; repositoryId: string } },
    detail = {},
  ) {
    this.store.appendAudit({
      tokenId: tokenIdOf(principal),
      action,
      targetKind: 'item',
      targetId: result.item.id,
      detail: { repositoryId: result.item.repositoryId, ...detail },
    });
  }

  private auditSave(principal: Principal, action: string, result: SaveResult): SaveResult {
    this.audit(principal, action, result, {
      rev: result.revision.rev,
      ...(result.versionTag ? { versionTag: result.versionTag.name } : {}),
    });
    return result;
  }

  // --- reads ---------------------------------------------------------------------------------

  getItem(principal: Principal, address: string | Address, options: ReadOptions = {}): ItemView {
    const parsed = toAddress(address);
    this.access.requireRead(principal, parsed.repositoryId);
    return this.content.getItem(parsed, readOptions(principal, options));
  }

  getFile(principal: Principal, address: string | Address, path: string, options: ReadOptions = {}): FileView {
    const parsed = toAddress(address);
    this.access.requireRead(principal, parsed.repositoryId);
    return this.content.getFile(parsed, path, readOptions(principal, options));
  }

  listRevisions(principal: Principal, key: ItemKey, options: ReadOptions = {}): RevisionEntry[] {
    this.access.requireRead(principal, key.repositoryId);
    return this.content.listRevisions(key, readOptions(principal, options));
  }

  forkStatus(principal: Principal, key: ItemKey, options: ReadOptions = {}): ForkStatus | null {
    this.access.requireRead(principal, key.repositoryId);
    return this.content.forkStatus(key, readOptions(principal, options));
  }

  /**
   * Searches the repositories the principal may read; `repositoryIds`, when given, narrows them further
   * (repositories it may not read are silently left out).
   */
  searchItems(
    principal: Principal,
    query: Omit<ItemQuery, 'repositoryIds'> & { repositoryIds?: readonly string[] },
  ): ItemSummary[] {
    const includeDeleted = principal.kind === 'admin' && query.includeDeleted === true;
    let ids = this.access.readableRepositoryIds(principal, { includeDeleted });
    if (query.repositoryIds) {
      const wanted = new Set(query.repositoryIds.map((id) => id.trim().toLowerCase()));
      ids = ids.filter((id) => wanted.has(id));
    }
    const { repositoryIds: _ignored, includeDeleted: _flag, ...rest } = query;
    return this.content.searchItems({ ...rest, repositoryIds: ids, ...(includeDeleted ? { includeDeleted } : {}) });
  }

  // --- writes (write access to the repository; audited) ----------------------------------------

  createItem(
    principal: Principal,
    input: {
      repositoryId: string;
      kind: ItemKind;
      files: readonly FileInput[];
      aliases?: readonly string[];
      message?: string;
    },
  ): SaveResult {
    this.access.requireWrite(principal, input.repositoryId);
    return transaction(this.store.db, () =>
      this.auditSave(
        principal,
        'item.create',
        this.content.createItem({ ...input, authorTokenId: tokenIdOf(principal) }),
      ),
    );
  }

  saveItem(
    principal: Principal,
    input: ItemKey & { ifMatch: string | null | undefined; files: readonly FileInput[]; message?: string },
  ): SaveResult {
    this.access.requireWrite(principal, input.repositoryId);
    return transaction(this.store.db, () =>
      this.auditSave(principal, 'item.save', this.content.saveItem({ ...input, authorTokenId: tokenIdOf(principal) })),
    );
  }

  revertItem(
    principal: Principal,
    input: ItemKey & { ifMatch: string | null | undefined; to: string | Ref; message?: string },
  ): SaveResult {
    this.access.requireWrite(principal, input.repositoryId);
    return transaction(this.store.db, () =>
      this.auditSave(
        principal,
        'item.revert',
        this.content.revertItem({ ...input, authorTokenId: tokenIdOf(principal) }),
      ),
    );
  }

  setItemAliases(principal: Principal, input: ItemKey & { aliases: readonly string[] }): string[] {
    this.access.requireWrite(principal, input.repositoryId);
    return transaction(this.store.db, () => {
      const aliases = this.content.setItemAliases(input);
      this.audit(principal, 'item.aliases', itemRef(input));
      return aliases;
    });
  }

  deleteItem(principal: Principal, key: ItemKey): void {
    this.access.requireWrite(principal, key.repositoryId);
    transaction(this.store.db, () => {
      this.content.deleteItem(key);
      this.audit(principal, 'item.delete', itemRef(key));
    });
  }

  /** Restores a soft-deleted item (admin only, spec §5). */
  restoreItem(principal: Principal, key: ItemKey): void {
    requireAdmin(principal);
    transaction(this.store.db, () => {
      this.content.restoreItem(key);
      this.audit(principal, 'item.restore', itemRef(key));
    });
  }

  /** Forks a readable item into a repository the principal may write. */
  fork(
    principal: Principal,
    input: { source: string | Address; repositoryId: string; aliases?: readonly string[]; message?: string },
  ): SaveResult {
    const source = toAddress(input.source);
    this.access.requireRead(principal, source.repositoryId);
    this.access.requireWrite(principal, input.repositoryId);
    return transaction(this.store.db, () => {
      const result = this.content.fork({ ...input, source, authorTokenId: tokenIdOf(principal) });
      return this.auditSave(principal, 'item.fork', result);
    });
  }
}
