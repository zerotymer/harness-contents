import { type Limits, loadLimits } from './storage/limits.ts';

/** Runtime configuration read from environment variables (spec §3, §5-1, §7, §8-1). */
export interface Config {
  host: string;
  port: number;
  /** SQLite database file (`HCS_DB_PATH`, default `data/hcs.db`). */
  dbPath: string;
  limits: Limits;
  /** `HCS_ADMIN_PASSWORD`, or null when unset or empty. Never log it. Length is checked by `AdminLogin`. */
  adminPassword: string | null;
  /** `HCS_TRUSTED_PROXIES`: comma-separated IPs or CIDR ranges whose `X-Forwarded-For` is trusted. */
  trustedProxies: string[];
  /** `HCS_LOG_FILE`: log lines are also appended here when set. */
  logFile: string | null;
}

const DEFAULT_BIND = '127.0.0.1:7878';
const DEFAULT_DB_PATH = 'data/hcs.db';

/**
 * Parses `HCS_BIND` ("host:port", default `127.0.0.1:7878`), `HCS_DB_PATH`, the size-limit variables,
 * `HCS_ADMIN_PASSWORD`, `HCS_TRUSTED_PROXIES` and `HCS_LOG_FILE`.
 * Binding beyond loopback happens only when set explicitly.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const bind = env.HCS_BIND?.trim() || DEFAULT_BIND;
  const sep = bind.lastIndexOf(':');
  if (sep <= 0) throw new Error(`HCS_BIND must be "host:port", got "${bind}"`);
  const host = bind.slice(0, sep).replace(/^\[(.*)\]$/, '$1');
  const port = Number(bind.slice(sep + 1));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`HCS_BIND has an invalid port: "${bind}"`);
  }
  return {
    host,
    port,
    dbPath: env.HCS_DB_PATH?.trim() || DEFAULT_DB_PATH,
    limits: loadLimits(env),
    // Taken verbatim: surrounding spaces may be part of the password.
    adminPassword: env.HCS_ADMIN_PASSWORD ? env.HCS_ADMIN_PASSWORD : null,
    trustedProxies: (env.HCS_TRUSTED_PROXIES ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
    logFile: env.HCS_LOG_FILE?.trim() || null,
  };
}
