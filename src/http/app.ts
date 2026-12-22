import { Hono, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AdminLogin } from '../auth/admin.ts';
import type { GuardedContent } from '../auth/guarded-content.ts';
import { Management } from '../auth/management.ts';
import { authInfoFor, createMcp } from '../mcp/server.ts';
import { SERVICE_VERSION } from '../version.ts';
import { type AuthEnv, authenticate, clientIp, type HttpAuth } from './auth.ts';
import { notFound, onError, problem } from './problem.ts';
import { restRoutes } from './rest.ts';
import { uiRoutes } from './ui.ts';
import { webRoutes } from './web.ts';

export interface AppServices {
  auth: HttpAuth;
  adminLogin: AdminLogin;
  /** Content operations behind the permission checks; shared by every entry point. */
  content: GuardedContent;
  /** Request body limit in bytes for content writes (spec §7-1). */
  maxRequestBytes: number;
  /** Origins a browser may call `/mcp` from (`HCS_ALLOWED_ORIGINS`, normalized); default none. */
  allowedOrigins?: readonly string[];
}

/**
 * DNS-rebinding protection required by the MCP spec (spec §6-2): a request carrying an `Origin` that is not
 * allowed is refused with `403`. Requests without `Origin` (non-browser clients) pass.
 */
function originCheck(allowed: readonly string[]): MiddlewareHandler<AuthEnv> {
  const origins = new Set(allowed);
  return async (c, next) => {
    const origin = c.req.header('origin');
    if (origin !== undefined) {
      let normalized = 'null';
      try {
        normalized = new URL(origin).origin;
      } catch {
        // unparsable: refused below
      }
      if (normalized === 'null' || !origins.has(normalized)) {
        return problem(403, 'origin_not_allowed', 'this Origin may not call the MCP endpoint');
      }
    }
    await next();
  };
}

/** The login request is a small JSON object; anything larger is refused before it is read. */
const LOGIN_BODY_LIMIT = 4 * 1024;

/**
 * Builds the HTTP application. Entry points (REST `/v1`, MCP `/mcp`, web UI API `/ui/api`) are mounted
 * here; every one of them authenticates through the same middleware. Without `services` only `/health`
 * is served.
 */
export function createApp(services?: AppServices): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  app.onError(onError);
  app.notFound(() => notFound());

  // Unauthenticated health check (spec §6-1).
  app.get('/health', (c) => c.json({ status: 'ok', version: SERVICE_VERSION }));

  if (!services) return app;
  const { auth, adminLogin, content, maxRequestBytes } = services;
  const mcp = createMcp({ content, maxRequestBytes, warn: (message) => auth.logger.warn(message) });

  // Admin login (spec §5-1): needs no token, so it is registered before the web UI API's auth middleware.
  // A failure looks like any other web UI API authentication failure: the uniform 404, after a fixed delay.
  app.post(
    '/ui/api/admin/login',
    bodyLimit({ maxSize: LOGIN_BODY_LIMIT, onError: () => problem(413, 'limit_exceeded', 'request body too large') }),
    async (c) => {
      let password: unknown;
      try {
        password = ((await c.req.json()) as { password?: unknown } | null)?.password;
      } catch {
        password = undefined;
      }
      const issued = await adminLogin.login(password);
      if (!issued) {
        auth.logger.authFailure({ ip: clientIp(auth, c), kind: 'admin_login', path: c.req.path });
        return notFound();
      }
      return c.json({ token: issued.value, expiresAt: issued.token.expiresAt }, 200, { 'cache-control': 'no-store' });
    },
  );

  app.use('/v1/*', authenticate(auth, 'rest'));
  app.use('/ui/api/*', authenticate(auth, 'ui'));
  app.use('/mcp', originCheck(services.allowedOrigins ?? []));
  app.use('/mcp', authenticate(auth, 'mcp'));

  app.route('/v1', restRoutes({ content, maxRequestBytes }));
  app.route(
    '/ui/api',
    uiRoutes({ content, management: new Management(content.content.store), tokens: auth.tokens, maxRequestBytes }),
  );
  // The web UI page and its static files (spec §6-3). `/` and `/ui` lead to it.
  app.get('/', (c) => c.redirect('/ui/'));
  app.get('/ui', (c) => c.redirect('/ui/'));
  app.route('/', webRoutes());
  app.all('/mcp', (c) => mcp.fetch(c.req.raw, { authInfo: authInfoFor(c.var.principal) }));

  return app;
}
