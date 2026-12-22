import type { Context } from 'hono';
import { Hono } from 'hono';
import type { GuardedContent } from '../auth/guarded-content.ts';
import type { Management } from '../auth/management.ts';
import { type Principal, requireAdmin, type TokenInfo, type TokenService } from '../auth/tokens.ts';
import { formatAddress } from '../domain/address.ts';
import { ValidationError } from '../storage/errors.ts';
import type { Grant, Item, Project, Repository } from '../storage/store.ts';
import type { AuthEnv } from './auth.ts';
import {
  badRequest,
  hashedJsonRead,
  jsonBody,
  kindOf,
  optionalString,
  optionalStrings,
  readAddress,
  registerContentRoutes,
  requiredString,
  writeKey,
  writeLimit,
} from './content-routes.ts';
import { saveJson, summaryJson } from './json.ts';
import { notFound, onError } from './problem.ts';

/**
 * The web UI API `/ui/api/*` (spec §6-3). Not a public contract: unversioned, it changes with the web UI.
 * It accepts project and admin tokens (and no token, for public reads). Content routes are the REST ones
 * (`content-routes.ts`); on top come what the editor needs (search over every readable repository, revert,
 * aliases, fork status) and the admin's management functions under `/admin`, which answer anyone but the
 * admin with the uniform `404`.
 */

// --- JSON shapes (snake_case, like REST) ---------------------------------------------------------

const repositoryJson = (repo: Repository) => ({
  id: repo.id,
  visibility: repo.visibility,
  description: repo.description,
  aliases: repo.aliases,
  created_at: repo.createdAt,
  deleted_at: repo.deletedAt,
});

const projectJson = (project: Project) => ({
  id: project.id,
  description: project.description,
  default_repository_id: project.defaultRepositoryId,
  aliases: project.aliases,
  created_at: project.createdAt,
});

const grantJson = (grant: Grant) => ({
  project_id: grant.projectId,
  repository_id: grant.repositoryId,
  access: grant.access,
  created_at: grant.createdAt,
});

/** A token record without hash or value (spec §5: the value is shown once, at issuance). */
const tokenJson = (token: TokenInfo) => ({
  id: token.id,
  scope: token.scope,
  project_id: token.projectId,
  access: token.access,
  label: token.label,
  source: token.source,
  created_at: token.createdAt,
  expires_at: token.expiresAt,
  revoked_at: token.revokedAt,
  last_used_at: token.lastUsedAt,
});

const deletedItemJson = (item: Item) => ({
  address: formatAddress(item.repositoryId, item.id),
  repository_id: item.repositoryId,
  item_id: item.id,
  kind: item.kind,
  aliases: item.aliases,
  created_at: item.createdAt,
  deleted_at: item.deletedAt,
});

function principalJson(principal: Principal) {
  if (principal.kind === 'anonymous') return { kind: 'anonymous' };
  if (principal.kind === 'admin') return { kind: 'admin', token_id: principal.tokenId };
  return { kind: 'project', token_id: principal.tokenId, project_id: principal.projectId, access: principal.access };
}

/** Admin responses carry management data; never keep them in a cache. */
const NO_STORE = { 'Cache-Control': 'no-store' };

const flag = (c: Context, name: string) => c.req.query(name) === 'true';

// --- routes -----------------------------------------------------------------------------------------

export interface UiOptions {
  content: GuardedContent;
  management: Management;
  tokens: TokenService;
  maxRequestBytes: number;
}

/** The `/ui/api` routes (except the login, which needs no token). */
export function uiRoutes({ content, management, tokens, maxRequestBytes }: UiOptions): Hono<AuthEnv> {
  const ui = new Hono<AuthEnv>();
  ui.onError(onError);
  const limit = writeLimit(maxRequestBytes);
  const store = content.content.store;

  // Who the token stands for, so the UI knows what to offer.
  ui.get('/me', (c) => {
    const principal = c.var.principal;
    const project = principal.kind === 'project' ? store.getProject(principal.projectId) : undefined;
    return c.json(
      { ...principalJson(principal), ...(project ? { project: projectJson(project) } : {}) },
      200,
      NO_STORE,
    );
  });

  // Repositories the principal may read, with its access to each.
  ui.get('/repos', (c) => {
    const principal = c.var.principal;
    const repos = content.access.readableRepositoryIds(principal).map((id) => ({
      ...repositoryJson(store.getRepository(id) as Repository),
      access: content.access.repositoryAccess(principal, id),
    }));
    return c.json({ repositories: repos }, 200, NO_STORE);
  });

  // Search over every readable repository (or the ones named by `repository=`), by kind, alias, tag and
  // attribute; `include_deleted=true` takes effect for the admin only.
  ui.get('/items', (c) => {
    const kind = c.req.query('kind');
    const repositoryIds = c.req.queries('repository');
    const aliases = c.req.queries('alias');
    const tags = c.req.queries('tag');
    const attributes: Record<string, string> = {};
    for (const [key, values] of Object.entries(c.req.queries())) {
      if (key.startsWith('attr.') && key.length > 5) attributes[key.slice(5)] = values[0] as string;
    }
    const items = content.searchItems(c.var.principal, {
      ...(kind === undefined || kind === '' ? {} : { kind: kindOf(kind) }),
      ...(repositoryIds ? { repositoryIds } : {}),
      ...(aliases ? { aliases } : {}),
      ...(tags ? { tags } : {}),
      ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
      ...(flag(c, 'include_deleted') ? { includeDeleted: true } : {}),
    });
    return hashedJsonRead(c, { items: items.map(summaryJson) });
  });

  registerContentRoutes(ui, { content, maxRequestBytes, basePath: '/ui/api', includeDeletedParam: true });

  // Revert (spec §4-2): a new revision with the content of `to` (a revision number or version tag).
  ui.post('/repos/:repo/items/:item/revert', limit, async (c) => {
    const key = writeKey(c);
    const body = await jsonBody(c);
    const to = body.to;
    if (typeof to !== 'string' && typeof to !== 'number') throw badRequest('"to" must be a revision or a tag');
    const message = optionalString(body, 'message');
    const result = content.revertItem(c.var.principal, {
      ...key,
      ifMatch: c.req.header('if-match'),
      to: String(to),
      ...(message === undefined ? {} : { message }),
    });
    return c.json(saveJson(result), 200, { ETag: result.etag });
  });

  ui.put('/repos/:repo/items/:item/aliases', limit, async (c) => {
    const key = writeKey(c);
    const aliases = optionalStrings(await jsonBody(c), 'aliases');
    if (aliases === undefined) throw badRequest('"aliases" is required');
    return c.json({ aliases: content.setItemAliases(c.var.principal, { ...key, aliases }) });
  });

  // Whether the origin of a fork has moved on (spec §4-3: a human decides whether to update).
  ui.get('/repos/:repo/items/:item/fork-status', (c) => {
    const address = readAddress(c);
    const status = content.forkStatus(
      c.var.principal,
      address,
      flag(c, 'include_deleted') ? { includeDeleted: true } : {},
    );
    return c.json(
      {
        fork_status: status && {
          forked_from: {
            address: formatAddress(status.origin.repositoryId, status.origin.itemId, status.origin.rev),
            repository_id: status.origin.repositoryId,
            item_id: status.origin.itemId,
            rev: status.origin.rev,
          },
          origin_latest_rev: status.originLatestRev,
          origin_deleted: status.originDeleted,
          behind: status.behind,
        },
      },
      200,
      { 'Cache-Control': 'private, no-cache' },
    );
  });

  ui.route('/admin', adminRoutes({ content, management, tokens, maxRequestBytes }));
  return ui;
}

/** `/ui/api/admin/*` (spec §6-3): management, for the admin only. */
function adminRoutes({ content, management, tokens, maxRequestBytes }: UiOptions): Hono<AuthEnv> {
  const admin = new Hono<AuthEnv>();
  admin.onError(onError);
  const limit = writeLimit(maxRequestBytes);

  // Everyone else gets the uniform 404, even for paths that do not exist, so nothing here is revealed.
  admin.use('*', async (c, next) => {
    if (c.var.principal.kind !== 'admin') return notFound();
    await next();
  });
  admin.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  const actor = (c: Context<AuthEnv>): Principal => {
    const principal = c.var.principal;
    requireAdmin(principal);
    return principal;
  };

  // --- projects

  admin.get('/projects', (c) => c.json({ projects: management.listProjects(actor(c)).map(projectJson) }));

  admin.post('/projects', limit, async (c) => {
    const body = await jsonBody(c, { emptyIsObject: true });
    const description = optionalString(body, 'description');
    const aliases = optionalStrings(body, 'aliases');
    const created = management.createProject(actor(c), {
      ...(description === undefined ? {} : { description }),
      ...(aliases ? { aliases } : {}),
    });
    return c.json(
      {
        project: projectJson(created.project),
        repository: repositoryJson(created.repository),
        grant: grantJson(created.grant),
      },
      201,
      { Location: `/ui/api/admin/projects/${created.project.id}` },
    );
  });

  admin.get('/projects/:pid', (c) => {
    const detail = management.getProject(actor(c), c.req.param('pid'));
    return c.json({ project: projectJson(detail.project), grants: detail.grants.map(grantJson) });
  });

  admin.patch('/projects/:pid', limit, async (c) => {
    const body = await jsonBody(c);
    const description = optionalString(body, 'description');
    const aliases = optionalStrings(body, 'aliases');
    const project = management.updateProject(actor(c), c.req.param('pid'), {
      ...(description === undefined ? {} : { description }),
      ...(aliases ? { aliases } : {}),
    });
    return c.json({ project: projectJson(project) });
  });

  // --- repositories

  admin.get('/repos', (c) =>
    c.json({
      repositories: management
        .listRepositories(actor(c), { includeDeleted: flag(c, 'include_deleted') })
        .map(repositoryJson),
    }),
  );

  admin.post('/repos', limit, async (c) => {
    const body = await jsonBody(c, { emptyIsObject: true });
    const visibility = optionalString(body, 'visibility');
    const description = optionalString(body, 'description');
    const aliases = optionalStrings(body, 'aliases');
    const repo = management.createRepository(actor(c), {
      ...(visibility === undefined ? {} : { visibility }),
      ...(description === undefined ? {} : { description }),
      ...(aliases ? { aliases } : {}),
    });
    return c.json({ repository: repositoryJson(repo) }, 201, { Location: `/ui/api/admin/repos/${repo.id}` });
  });

  admin.get('/repos/:rid', (c) => {
    const detail = management.getRepository(actor(c), c.req.param('rid'));
    return c.json({ repository: repositoryJson(detail.repository), grants: detail.grants.map(grantJson) });
  });

  admin.patch('/repos/:rid', limit, async (c) => {
    const body = await jsonBody(c);
    const visibility = optionalString(body, 'visibility');
    const description = optionalString(body, 'description');
    const aliases = optionalStrings(body, 'aliases');
    const repo = management.updateRepository(actor(c), c.req.param('rid'), {
      ...(visibility === undefined ? {} : { visibility }),
      ...(description === undefined ? {} : { description }),
      ...(aliases ? { aliases } : {}),
    });
    return c.json({ repository: repositoryJson(repo) });
  });

  admin.delete('/repos/:rid', (c) =>
    c.json({ repository: repositoryJson(management.deleteRepository(actor(c), c.req.param('rid'))) }),
  );

  admin.post('/repos/:rid/restore', (c) =>
    c.json({ repository: repositoryJson(management.restoreRepository(actor(c), c.req.param('rid'))) }),
  );

  // --- grants

  admin.get('/grants', (c) => {
    const projectId = c.req.query('project');
    const repositoryId = c.req.query('repository');
    const grants = management.listGrants(actor(c), {
      ...(projectId === undefined ? {} : { projectId }),
      ...(repositoryId === undefined ? {} : { repositoryId }),
    });
    return c.json({ grants: grants.map(grantJson) });
  });

  // Adds the grant, or changes its access.
  admin.put('/grants/:pid/:rid', limit, async (c) => {
    const access = requiredString(await jsonBody(c), 'access');
    const grant = management.setGrant(actor(c), c.req.param('pid'), c.req.param('rid'), access);
    return c.json({ grant: grantJson(grant) });
  });

  admin.delete('/grants/:pid/:rid', (c) => {
    management.removeGrant(actor(c), c.req.param('pid'), c.req.param('rid'));
    return c.body(null, 204);
  });

  // --- tokens (spec §5, §5-2)

  admin.get('/tokens', (c) => {
    const projectId = c.req.query('project');
    return c.json({ tokens: tokens.list(actor(c), projectId).map(tokenJson) });
  });

  // The value is in this response only; it is never stored or shown again.
  admin.post('/tokens', limit, async (c) => {
    const body = await jsonBody(c);
    const label = optionalString(body, 'label');
    const expiresAt = optionalString(body, 'expires_at');
    const issued = tokens.issueProjectToken(actor(c), {
      projectId: requiredString(body, 'project_id'),
      access: requiredString(body, 'access') as 'read' | 'write',
      ...(label === undefined ? {} : { label }),
      expiresAt: expiresAt ?? null,
    });
    return c.json({ token: tokenJson(issued.token), value: issued.value }, 201);
  });

  admin.post('/tokens/:tid/revoke', (c) => {
    let token: TokenInfo;
    try {
      token = tokens.revoke(actor(c), c.req.param('tid'));
    } catch (error) {
      // A malformed id is as absent as an unknown one.
      if (error instanceof ValidationError) throw new ValidationError('not_found', 'not found');
      throw error;
    }
    return c.json({ token: tokenJson(token) });
  });

  // --- deleted items (spec §4-2: only the admin sees them; they can be restored)

  admin.get('/items/deleted', (c) => c.json({ items: management.listDeletedItems(actor(c)).map(deletedItemJson) }));

  admin.post('/repos/:repo/items/:item/restore', (c) => {
    const key = writeKey(c);
    content.restoreItem(actor(c), key);
    return c.json({ address: formatAddress(key.repositoryId, key.itemId) });
  });

  return admin;
}
