import { transaction } from '../storage/db.ts';
import { ValidationError } from '../storage/errors.ts';
import { normalizeUuid } from '../storage/normalize.ts';
import type { Access, Grant, Item, Project, Repository, Store, Visibility } from '../storage/store.ts';
import { type Principal, requireAdmin } from './tokens.ts';

/** Longest repository or project description, in characters. */
export const DESCRIPTION_MAX = 1000;

const VISIBILITIES: readonly Visibility[] = ['private', 'public'];
const ACCESSES: readonly Access[] = ['read', 'write'];

export interface ProjectDetail {
  project: Project;
  grants: Grant[];
}

export interface RepositoryDetail {
  repository: Repository;
  grants: Grant[];
}

export interface CreatedProject {
  project: Project;
  /** The project's dedicated default repository, granted with `write` (spec §4-3). */
  repository: Repository;
  grant: Grant;
}

function description(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if ([...text].length > DESCRIPTION_MAX) {
    throw new ValidationError('invalid_description', `the description is longer than ${DESCRIPTION_MAX} characters`);
  }
  return text;
}

function visibility(raw: string | undefined): Visibility | undefined {
  if (raw === undefined) return undefined;
  if (!VISIBILITIES.includes(raw as Visibility)) {
    throw new ValidationError('invalid_visibility', 'visibility must be "private" or "public"');
  }
  return raw as Visibility;
}

function access(raw: string): Access {
  if (!ACCESSES.includes(raw as Access))
    throw new ValidationError('invalid_access', 'access must be "read" or "write"');
  return raw as Access;
}

const missing = () => new ValidationError('not_found', 'not found');

/** A UUID from a request, or the uniform `not_found` if it is not one. */
function uuid(raw: string): string {
  try {
    return normalizeUuid(raw);
  } catch {
    throw missing();
  }
}

/**
 * The admin's management functions (spec §3, §5, §6-3): projects, repositories, grants and the list of
 * soft-deleted items. Every method requires the admin (others get the uniform `not_found`) and every change
 * leaves an audit record. Tokens are managed by `TokenService`, item restore by `GuardedContent`.
 */
export class Management {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private audit(actor: { tokenId: string }, action: string, targetKind: string, targetId: string, detail = {}) {
    this.store.appendAudit({ tokenId: actor.tokenId, action, targetKind, targetId, detail });
  }

  private repository(id: string): Repository {
    const repo = this.store.getRepository(uuid(id));
    if (!repo) throw missing();
    return repo;
  }

  private project(id: string): Project {
    const project = this.store.getProject(uuid(id));
    if (!project) throw missing();
    return project;
  }

  // --- projects ----------------------------------------------------------------------------------

  listProjects(actor: Principal): Project[] {
    requireAdmin(actor);
    return this.store.listProjectIds().map((id) => this.store.getProject(id) as Project);
  }

  getProject(actor: Principal, id: string): ProjectDetail {
    requireAdmin(actor);
    const project = this.project(id);
    return { project, grants: this.store.listGrants(project.id) };
  }

  /** Creates a project with its own private default repository, granted with `write` (spec §4-3). */
  createProject(actor: Principal, input: { description?: string; aliases?: readonly string[] }): CreatedProject {
    requireAdmin(actor);
    const text = description(input.description) ?? '';
    return transaction(this.store.db, () => {
      const repo = this.store.createRepository({ visibility: 'private' });
      const project = this.store.createProject({
        defaultRepositoryId: repo.id,
        description: text,
        ...(input.aliases ? { aliases: input.aliases } : {}),
      });
      this.store.updateRepository(repo.id, { description: `Default repository of project ${project.id}` });
      const grant = this.store.setGrant(project.id, repo.id, 'write');
      this.audit(actor, 'project.create', 'project', project.id, { defaultRepositoryId: repo.id });
      return { project, repository: this.store.getRepository(repo.id) as Repository, grant };
    });
  }

  updateProject(actor: Principal, id: string, input: { description?: string; aliases?: readonly string[] }): Project {
    requireAdmin(actor);
    const text = description(input.description);
    return transaction(this.store.db, () => {
      const project = this.project(id);
      this.store.updateProject(project.id, text === undefined ? {} : { description: text });
      if (input.aliases) this.store.setAliases('project', project.id, input.aliases);
      this.audit(actor, 'project.update', 'project', project.id);
      return this.store.getProject(project.id) as Project;
    });
  }

  // --- repositories -----------------------------------------------------------------------------

  listRepositories(actor: Principal, options: { includeDeleted?: boolean } = {}): Repository[] {
    requireAdmin(actor);
    return this.store
      .listRepositoryIds(options.includeDeleted ? { includeDeleted: true } : {})
      .map((id) => this.store.getRepository(id) as Repository);
  }

  getRepository(actor: Principal, id: string): RepositoryDetail {
    requireAdmin(actor);
    const repository = this.repository(id);
    return { repository, grants: this.store.listAllGrants({ repositoryId: repository.id }) };
  }

  createRepository(
    actor: Principal,
    input: { visibility?: string; description?: string; aliases?: readonly string[] },
  ): Repository {
    requireAdmin(actor);
    const vis = visibility(input.visibility) ?? 'private';
    const text = description(input.description) ?? '';
    return transaction(this.store.db, () => {
      const repo = this.store.createRepository({
        visibility: vis,
        description: text,
        ...(input.aliases ? { aliases: input.aliases } : {}),
      });
      this.audit(actor, 'repository.create', 'repository', repo.id, { visibility: vis });
      return repo;
    });
  }

  updateRepository(
    actor: Principal,
    id: string,
    input: { visibility?: string; description?: string; aliases?: readonly string[] },
  ): Repository {
    requireAdmin(actor);
    const vis = visibility(input.visibility);
    const text = description(input.description);
    return transaction(this.store.db, () => {
      const repo = this.repository(id);
      this.store.updateRepository(repo.id, {
        ...(vis === undefined ? {} : { visibility: vis }),
        ...(text === undefined ? {} : { description: text }),
      });
      if (input.aliases) this.store.setAliases('repository', repo.id, input.aliases);
      this.audit(actor, 'repository.update', 'repository', repo.id, vis === undefined ? {} : { visibility: vis });
      return this.store.getRepository(repo.id) as Repository;
    });
  }

  /** Soft delete (spec §4-2): the repository and its items drop out of every non-admin read. Idempotent. */
  deleteRepository(actor: Principal, id: string): Repository {
    return this.setRepositoryDeleted(actor, id, true);
  }

  restoreRepository(actor: Principal, id: string): Repository {
    return this.setRepositoryDeleted(actor, id, false);
  }

  private setRepositoryDeleted(actor: Principal, id: string, deleted: boolean): Repository {
    requireAdmin(actor);
    return transaction(this.store.db, () => {
      const repo = this.repository(id);
      if ((repo.deletedAt !== null) !== deleted) {
        this.store.setRepositoryDeleted(repo.id, deleted);
        this.audit(actor, deleted ? 'repository.delete' : 'repository.restore', 'repository', repo.id);
      }
      return this.store.getRepository(repo.id) as Repository;
    });
  }

  // --- grants -------------------------------------------------------------------------------------

  listGrants(actor: Principal, filter: { projectId?: string; repositoryId?: string } = {}): Grant[] {
    requireAdmin(actor);
    return this.store.listAllGrants({
      ...(filter.projectId === undefined ? {} : { projectId: uuid(filter.projectId) }),
      ...(filter.repositoryId === undefined ? {} : { repositoryId: uuid(filter.repositoryId) }),
    });
  }

  /** Adds a grant, or changes the access of an existing one. */
  setGrant(actor: Principal, projectId: string, repositoryId: string, accessLevel: string): Grant {
    requireAdmin(actor);
    const level = access(accessLevel);
    return transaction(this.store.db, () => {
      const project = this.project(projectId);
      const repo = this.repository(repositoryId);
      const grant = this.store.setGrant(project.id, repo.id, level);
      this.audit(actor, 'grant.set', 'project', project.id, { repositoryId: repo.id, access: level });
      return grant;
    });
  }

  removeGrant(actor: Principal, projectId: string, repositoryId: string): void {
    requireAdmin(actor);
    transaction(this.store.db, () => {
      const project = this.project(projectId);
      const repo = this.repository(repositoryId);
      if (!this.store.listGrants(project.id).some((g) => g.repositoryId === repo.id)) throw missing();
      this.store.removeGrant(project.id, repo.id);
      this.audit(actor, 'grant.remove', 'project', project.id, { repositoryId: repo.id });
    });
  }

  // --- deleted items ----------------------------------------------------------------------------

  /** Soft-deleted items, newest deletion first (restore them with `GuardedContent.restoreItem`). */
  listDeletedItems(actor: Principal): Item[] {
    requireAdmin(actor);
    return this.store.listDeletedItems();
  }
}
