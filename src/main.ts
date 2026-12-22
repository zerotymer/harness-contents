import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { serve } from '@hono/node-server';
import { AdminLogin } from './auth/admin.ts';
import { ClientIpResolver } from './auth/client-ip.ts';
import { GuardedContent } from './auth/guarded-content.ts';
import { Logger } from './auth/log.ts';
import { AccessControl } from './auth/permissions.ts';
import { TokenService } from './auth/tokens.ts';
import { configWarnings, describeConfig, loadConfig } from './config.ts';
import { ContentService } from './domain/items.ts';
import { createApp } from './http/app.ts';
import { openDatabase } from './storage/db.ts';
import { Store } from './storage/store.ts';
import { SERVICE_VERSION } from './version.ts';

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (error) {
  process.stderr.write(`hcs: ${(error as Error).message}\n`);
  process.exit(1);
}
if (config.logFile) {
  // Fail at startup, not on the first authentication failure fail2ban would miss.
  try {
    mkdirSync(dirname(config.logFile), { recursive: true });
    appendFileSync(config.logFile, '');
  } catch (error) {
    process.stderr.write(`hcs: cannot write HCS_LOG_FILE ${config.logFile}: ${(error as Error).message}\n`);
    process.exit(1);
  }
}
const logger = new Logger({ logFile: config.logFile });
logger.info(`config ${describeConfig(config)}`);
for (const warning of configWarnings(config)) logger.warn(warning);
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
