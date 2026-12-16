import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AdminLogin } from '../auth/admin.ts';
import type { GuardedContent } from '../auth/guarded-content.ts';
import { SERVICE_VERSION } from '../version.ts';
import { type AuthEnv, authenticate, clientIp, type HttpAuth } from './auth.ts';
import { notFound, onError, problem } from './problem.ts';
import { restRoutes } from './rest.ts';

export interface AppServices {
  auth: HttpAuth;
  adminLogin: AdminLogin;
  /** Content operations behind the permission checks; shared by every entry point. */
  content: GuardedContent;
  /** Request body limit in bytes for content writes (spec §7-1). */
  maxRequestBytes: number;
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
  app.use('/mcp', authenticate(auth, 'mcp'));

  app.route('/v1', restRoutes({ content, maxRequestBytes }));

  return app;
}
