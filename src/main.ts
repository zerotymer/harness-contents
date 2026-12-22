import { serve } from '@hono/node-server';
import { AdminLogin } from './auth/admin.ts';
import { ClientIpResolver } from './auth/client-ip.ts';
import { GuardedContent } from './auth/guarded-content.ts';
import { Logger } from './auth/log.ts';
import { AccessControl } from './auth/permissions.ts';
import { TokenService } from './auth/tokens.ts';
import { loadConfig } from './config.ts';
import { ContentService } from './domain/items.ts';
import { createApp } from './http/app.ts';
import { openDatabase } from './storage/db.ts';
import { Store } from './storage/store.ts';
import { SERVICE_VERSION } from './version.ts';

const config = loadConfig();
const logger = new Logger({ logFile: config.logFile });
const db = openDatabase(config.dbPath);
const store = new Store(db, { limits: config.limits });
const tokens = new TokenService(store);
// Admin tokens never survive a restart, so a changed password takes effect at once (spec §5-1).
tokens.revokeAllAdminTokens();
const adminLogin = new AdminLogin({ password: config.adminPassword, tokens });
if (adminLogin.disabledReason) logger.warn(adminLogin.disabledReason);

const app = createApp({
  auth: { tokens, logger, ip: new ClientIpResolver(config.trustedProxies) },
  adminLogin,
  content: new GuardedContent(new ContentService(store), new AccessControl(store)),
  maxRequestBytes: config.limits.maxRequestBytes,
  allowedOrigins: config.allowedOrigins,
});
const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  logger.info(`${SERVICE_VERSION} listening on ${info.address}:${info.port} (db: ${config.dbPath})`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => {
      store.db.close();
      process.exit(0);
    });
  });
}
