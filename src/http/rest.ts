import { Hono } from 'hono';
import type { GuardedContent } from '../auth/guarded-content.ts';
import { denied } from '../auth/permissions.ts';
import { normalizeUuid } from '../storage/normalize.ts';
import type { AuthEnv } from './auth.ts';
import { hashedJsonRead, kindOf, registerContentRoutes } from './content-routes.ts';
import { summaryJson } from './json.ts';
import { onError } from './problem.ts';

/**
 * REST API v1 (spec §6-1): the shared item routes (`content-routes.ts`) plus the project's item listing.
 * Management functions are not here; they exist only in the web UI API (spec §6-1).
 */

export interface RestOptions {
  content: GuardedContent;
  /** Request body limit in bytes (spec §7-1: item limit + margin). */
  maxRequestBytes: number;
}

/** The `/v1` routes. Authentication (`c.var.principal`) is done by the middleware in front of them. */
export function restRoutes({ content, maxRequestBytes }: RestOptions): Hono<AuthEnv> {
  const rest = new Hono<AuthEnv>();
  rest.onError(onError);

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

  registerContentRoutes(rest, { content, maxRequestBytes, basePath: '/v1' });
  return rest;
}
