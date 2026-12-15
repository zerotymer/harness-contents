import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';
import type { ClientIpResolver } from '../auth/client-ip.ts';
import type { Logger } from '../auth/log.ts';
import { ANONYMOUS, type Principal, type TokenService } from '../auth/tokens.ts';
import { notFound } from './problem.ts';

/** Which entry point a request came through; decides admin-token acceptance and the failure response. */
export type Area = 'rest' | 'ui' | 'mcp';

export interface AuthEnv {
  Variables: { principal: Principal };
}

export interface HttpAuth {
  tokens: TokenService;
  logger: Logger;
  ip: ClientIpResolver;
  /** The connecting address; defaults to the Node socket's. Injected in tests. */
  remoteAddress?: (c: Context) => string | undefined;
}

function socketAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined; // not running on @hono/node-server (e.g. in-process tests)
  }
}

/** The client IP for logs, honouring `X-Forwarded-For` from trusted proxies only (spec §8-1). */
export function clientIp(auth: HttpAuth, c: Context): string {
  return auth.ip.resolve((auth.remoteAddress ?? socketAddress)(c), c.req.header('x-forwarded-for'));
}

/** RFC 6750 challenge for MCP (spec §6-2). */
export const MCP_CHALLENGE = 'Bearer realm="hcs", error="invalid_token"';

const BEARER_RE = /^Bearer[ ]+([\x21-\x7e]+)[ ]*$/i;

/**
 * Resolves `Authorization: Bearer <token>` into `c.var.principal`. No header means anonymous (public reads).
 * A malformed header, an unknown, expired or revoked token, or an admin token outside the web UI API is an
 * authentication failure: it is logged in the fixed fail2ban format and answered with the uniform `404`
 * (REST, web UI API) or `401` + `WWW-Authenticate` (MCP).
 */
export function authenticate(auth: HttpAuth, area: Area): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const header = c.req.header('authorization');
    let principal: Principal | null = ANONYMOUS;
    if (header !== undefined) {
      const match = BEARER_RE.exec(header);
      principal = match ? auth.tokens.authenticate(match[1] as string) : null;
      if (principal?.kind === 'admin' && area !== 'ui') principal = null;
    }
    if (principal === null) {
      auth.logger.authFailure({ ip: clientIp(auth, c), kind: 'bearer', path: c.req.path });
      if (area === 'mcp') {
        return c.body(null, 401, { 'WWW-Authenticate': MCP_CHALLENGE });
      }
      return notFound();
    }
    c.set('principal', principal);
    await next();
  };
}
