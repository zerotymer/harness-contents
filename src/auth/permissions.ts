import { ValidationError } from '../storage/errors.ts';
import type { Access, Store } from '../storage/store.ts';
import type { Principal } from './tokens.ts';

/** What a principal may do with one repository. */
export type RepositoryAccess = 'none' | Access;

/**
 * The permission matrix of spec §5, the same for every entry point:
 *
 * | Principal             | private repo                         | public repo         |
 * | --------------------- | ------------------------------------ | ------------------- |
 * | no token              | none                                 | read                |
 * | project token `read`  | read if granted                      | read                |
 * | project token `write` | grant's access (`read` or `write`)   | read, or grant's    |
 * | admin                 | write                                | write               |
 *
 * Soft-deleted repositories are visible to the admin only. Denial is reported as `not_found`, exactly like
 * absence, so private targets' existence is not revealed.
 */
export class AccessControl {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  repositoryAccess(principal: Principal, repositoryId: string): RepositoryAccess {
    let repo: ReturnType<Store['getRepository']>;
    try {
      repo = this.store.getRepository(repositoryId);
    } catch {
      return 'none'; // not a UUID
    }
    if (!repo) return 'none';
    if (principal.kind === 'admin') return 'write';
    if (repo.deletedAt !== null) return 'none';
    const publicRead: RepositoryAccess = repo.visibility === 'public' ? 'read' : 'none';
    if (principal.kind === 'anonymous') return publicRead;
    const grant = this.store.listGrants(principal.projectId).find((g) => g.repositoryId === repo.id);
    if (!grant) return publicRead;
    return grant.access === 'write' && principal.access === 'write' ? 'write' : 'read';
  }

  canRead(principal: Principal, repositoryId: string): boolean {
    return this.repositoryAccess(principal, repositoryId) !== 'none';
  }

  canWrite(principal: Principal, repositoryId: string): boolean {
    return this.repositoryAccess(principal, repositoryId) === 'write';
  }

  requireRead(principal: Principal, repositoryId: string): void {
    if (!this.canRead(principal, repositoryId)) throw denied();
  }

  requireWrite(principal: Principal, repositoryId: string): void {
    if (!this.canWrite(principal, repositoryId)) throw denied();
  }

  /** Repositories the principal may read: granted and `public` ones (all, for the admin). */
  readableRepositoryIds(principal: Principal, options: { includeDeleted?: boolean } = {}): string[] {
    if (principal.kind === 'admin') {
      return this.store.listRepositoryIds(options.includeDeleted ? { includeDeleted: true } : {});
    }
    const ids = new Set(this.store.listRepositoryIds({ visibility: 'public' }));
    if (principal.kind === 'project') {
      const live = new Set(this.store.listRepositoryIds());
      for (const grant of this.store.listGrants(principal.projectId)) {
        if (live.has(grant.repositoryId)) ids.add(grant.repositoryId);
      }
    }
    return [...ids].sort();
  }
}

/** The uniform denial: indistinguishable from a missing target (spec §5). */
export function denied(): ValidationError {
  return new ValidationError('not_found', 'not found');
}
