import { appendFileSync } from 'node:fs';
import { isIP } from 'node:net';

/** `admin_login`: wrong password. `bearer`: unknown, expired or revoked token, or an admin token outside the web UI. */
export type AuthFailureKind = 'admin_login' | 'bearer';

const MAX_PATH_LENGTH = 512;
const utf8 = new TextEncoder();

/** Keeps the path one `\S+` token: percent-encodes whitespace, control and non-ASCII characters; truncates. */
function logPath(path: string): string {
  let safe = '';
  for (const ch of path) {
    const code = ch.codePointAt(0) as number;
    if (code >= 0x21 && code <= 0x7e) safe += ch;
    else for (const byte of utf8.encode(ch)) safe += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  const truncated = safe.length > MAX_PATH_LENGTH ? safe.slice(0, MAX_PATH_LENGTH) : safe;
  return truncated === '' ? '/' : truncated;
}

/**
 * The fixed one-line authentication-failure record of spec §8-1 (a compatibility contract for fail2ban):
 * `<ISO8601 UTC> hcs auth_failed ip=<IP> kind=<admin_login|bearer> path=<path>`.
 * `path` must be the request path without the query string. A value that is not an IP becomes `unknown`.
 */
export function formatAuthFailure(at: Date, ip: string, kind: AuthFailureKind, path: string): string {
  const address = isIP(ip) ? ip : 'unknown';
  return `${at.toISOString()} hcs auth_failed ip=${address} kind=${kind} path=${logPath(path)}`;
}

export interface LoggerOptions {
  /** Also append every line to this file (`HCS_LOG_FILE`). */
  logFile?: string | null;
  /** Where lines go; defaults to standard output. Injected in tests. */
  write?: (line: string) => void;
  now?: () => Date;
}

/**
 * Service log: standard output, plus `HCS_LOG_FILE` when set (spec §8-1).
 * Never pass passwords, token values or bodies to any method.
 */
export class Logger {
  private readonly logFile: string | null;
  private readonly write: (line: string) => void;
  private readonly now: () => Date;

  constructor(options: LoggerOptions = {}) {
    this.logFile = options.logFile ?? null;
    this.write = options.write ?? ((line) => process.stdout.write(`${line}\n`));
    this.now = options.now ?? (() => new Date());
  }

  private emit(line: string): void {
    this.write(line);
    if (this.logFile) {
      try {
        appendFileSync(this.logFile, `${line}\n`);
      } catch (error) {
        process.stderr.write(`hcs: cannot write ${this.logFile}: ${(error as Error).message}\n`);
      }
    }
  }

  info(message: string): void {
    this.emit(`${this.now().toISOString()} hcs info ${message}`);
  }

  warn(message: string): void {
    this.emit(`${this.now().toISOString()} hcs warn ${message}`);
  }

  authFailure(input: { ip: string; kind: AuthFailureKind; path: string }): void {
    this.emit(formatAuthFailure(this.now(), input.ip, input.kind, input.path));
  }
}
