import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { IssuedToken, TokenService } from './tokens.ts';

/** Minimum admin password length, in characters (spec §5-1). */
export const MIN_ADMIN_PASSWORD_LENGTH = 8;
/** How long a failed login waits before answering (spec §5-1). */
export const DEFAULT_LOGIN_FAILURE_DELAY_MS = 1000;

export interface AdminLoginOptions {
  /** `HCS_ADMIN_PASSWORD`; null, empty or too short disables admin login. */
  password: string | null | undefined;
  tokens: TokenService;
  failureDelayMs?: number;
  /** Injected in tests. */
  delay?: (ms: number) => Promise<unknown>;
}

const digest = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

/**
 * Admin password login (spec §5-1). The password lives only in memory (it came from the environment);
 * comparison is constant-time and failures are answered after a fixed delay.
 */
export class AdminLogin {
  /** Null when admin login is enabled; otherwise why it is disabled (for the startup warning). */
  readonly disabledReason: string | null;
  private readonly passwordDigest: Buffer | null;
  private readonly tokens: TokenService;
  private readonly failureDelayMs: number;
  private readonly delay: (ms: number) => Promise<unknown>;

  constructor(options: AdminLoginOptions) {
    const password = options.password ?? '';
    if (password === '') {
      this.disabledReason = 'HCS_ADMIN_PASSWORD is not set; admin login is disabled';
    } else if ([...password].length < MIN_ADMIN_PASSWORD_LENGTH) {
      this.disabledReason = `HCS_ADMIN_PASSWORD is shorter than ${MIN_ADMIN_PASSWORD_LENGTH} characters; admin login is disabled`;
    } else {
      this.disabledReason = null;
    }
    // Comparing fixed-length digests keeps the comparison constant-time regardless of input length.
    this.passwordDigest = this.disabledReason === null ? digest(password) : null;
    this.tokens = options.tokens;
    this.failureDelayMs = options.failureDelayMs ?? DEFAULT_LOGIN_FAILURE_DELAY_MS;
    this.delay = options.delay ?? sleep;
  }

  get enabled(): boolean {
    return this.passwordDigest !== null;
  }

  /**
   * Issues an admin token for the right password, or returns null after the failure delay. When login is
   * disabled every attempt fails the same way. The caller logs the failure (it knows the client IP and path).
   */
  async login(password: unknown): Promise<IssuedToken | null> {
    const candidate = typeof password === 'string' ? digest(password) : null;
    const ok = this.passwordDigest !== null && candidate !== null && timingSafeEqual(candidate, this.passwordDigest);
    if (!ok) {
      await this.delay(this.failureDelayMs);
      return null;
    }
    return this.tokens.issueAdminToken();
  }
}
