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
  /**
   * `HCS_ALLOWED_ORIGINS`: comma-separated origins (`scheme://host[:port]`) a browser may call `/mcp` from;
   * a request with any other `Origin` is refused (spec §6-2). Normalized with `URL#origin`.
   */
  allowedOrigins: string[];
}

function parseOrigins(raw: string | undefined): string[] {
  return splitList(raw).map((entry) => {
    let origin: string;
    try {
      origin = new URL(entry).origin;
    } catch {
      origin = 'null';
    }
    if (origin === 'null') throw new Error(`HCS_ALLOWED_ORIGINS has an invalid origin: "${entry}"`);
    return origin;
  });
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

const DEFAULT_BIND = '127.0.0.1:7878';
const DEFAULT_DB_PATH = 'data/hcs.db';

/**
 * Parses `HCS_BIND` ("host:port", default `127.0.0.1:7878`), `HCS_DB_PATH`, the size-limit variables,
 * `HCS_ADMIN_PASSWORD`, `HCS_TRUSTED_PROXIES`, `HCS_LOG_FILE` and `HCS_ALLOWED_ORIGINS`.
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
    trustedProxies: splitList(env.HCS_TRUSTED_PROXIES),
    logFile: env.HCS_LOG_FILE?.trim() || null,
    allowedOrigins: parseOrigins(env.HCS_ALLOWED_ORIGINS),
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase()) || /^127\./.test(host);
}

/**
 * The startup summary of the configuration, for the log. It says whether an admin password is set but
 * never shows it (spec §8: never log passwords).
 */
export function describeConfig(config: Config): string {
  const bind = config.host.includes(':') ? `[${config.host}]:${config.port}` : `${config.host}:${config.port}`;
  const l = config.limits;
  return [
    `bind=${bind}`,
    `db=${config.dbPath}`,
    `log_file=${config.logFile ?? '-'}`,
    `admin_password=${config.adminPassword === null ? 'unset' : 'set'}`,
    `trusted_proxies=${config.trustedProxies.join(',') || '-'}`,
    `allowed_origins=${config.allowedOrigins.join(',') || '-'}`,
    `limits=file:${l.maxFileBytes},item:${l.maxItemBytes},files:${l.maxFilesPerItem},request:${l.maxRequestBytes}`,
  ].join(' ');
}

/** Warnings about a configuration that runs but is probably not what an operator wants (spec §3, §8-1). */
export function configWarnings(config: Config): string[] {
  const warnings: string[] = [];
  if (!isLoopback(config.host)) {
    warnings.push(
      `HCS_BIND listens on ${config.host}, not loopback: the service speaks plain HTTP; put a TLS reverse proxy in front`,
    );
  }
  return warnings;
}
