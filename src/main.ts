import { serve } from '@hono/node-server';
import { loadConfig } from './config.ts';
import { createApp } from './http/app.ts';
import { openDatabase } from './storage/db.ts';
import { Store } from './storage/store.ts';
import { SERVICE_VERSION } from './version.ts';

const config = loadConfig();
const db = openDatabase(config.dbPath);
// Not yet used by the HTTP layer; opened at start so migrations run (instruction 0002).
const store = new Store(db, { limits: config.limits });
const server = serve({ fetch: createApp().fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`hcs ${SERVICE_VERSION} listening on ${info.address}:${info.port} (db: ${config.dbPath})`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => {
      store.db.close();
      process.exit(0);
    });
  });
}
