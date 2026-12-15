import { createHash, randomBytes } from 'node:crypto';
import { transaction } from '../storage/db.ts';
import { ValidationError } from '../storage/errors.ts';
import type { Access, Store, Token } from '../storage/store.ts';

/** Who is making a request (spec §5). */
export type Principal =
  | { kind: 'anonymous' }
  | { kind: 'project'; tokenId: string; projectId: string; access: Access }
  | { kind: 'admin'; tokenId: string };

export const ANONYMOUS: Principal = Object.freeze({ kind: 'anonymous' });

/** A token record as shown to the admin: never the hash, never the value. */
export type TokenInfo = Omit<Token, 'hash'>;

/** A newly issued token. `value` is returned exactly once and is never stored (spec §5). */
export interface IssuedToken {
  token: TokenInfo;
  value: string;
}

/** Admin tokens last 12 hours (spec §5-1). */
export const ADMIN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const TOKEN_PREFIX = 'hcs_';
/** `last_used_at` is refreshed at most this often, to avoid a write on every request. */
const TOUCH_INTERVAL_MS = 60 * 1000;

/** A fresh random token value: `hcs_` + 256 random bits in base64url. */
export function generateTokenValue(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** The stored form of a token. Values carry 256 random bits, so an unsalted SHA-256 suffices. */
export function hashToken(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function tokenInfo(token: Token): TokenInfo {
  const { hash: _hash, ...info } = token;
  return info;
}

/** Throws the uniform `not_found` unless the principal is the admin (spec §5: denial looks like absence). */
export function requireAdmin(principal: Principal): asserts principal is { kind: 'admin'; tokenId: string } {
  if (principal.kind !== 'admin') throw new ValidationError('not_found', 'not found');
}

export interface TokenServiceOptions {
  now?: () => Date;
}

/** Issuing, revoking and checking tokens (spec §5, §5-1, §5-2). Only hashes reach the database. */
export class TokenService {
  readonly store: Store;
  private readonly now: () => Date;

  constructor(store: Store, options: TokenServiceOptions = {}) {
    this.store = store;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Issues a project token (admin only). `expiresAt` is fixed now and can never change (spec §5-2);
   * null or omitted means it never expires.
   */
  issueProjectToken(
    actor: Principal,
    input: { projectId: string; access: Access; label?: string; expiresAt?: string | null },
  ): IssuedToken {
    requireAdmin(actor);
    if (input.access !== 'read' && input.access !== 'write') {
      throw new ValidationError('invalid_access', 'access must be "read" or "write"');
    }
    const expiresAt = this.parseExpiry(input.expiresAt);
    const label = (input.label ?? '').trim();
    if (label.length > 200) throw new ValidationError('invalid_label', 'label is longer than 200 characters');
    return transaction(this.store.db, () => {
      const project = this.store.getProject(input.projectId);
      if (!project) throw new ValidationError('not_found', 'project not found');
      const value = generateTokenValue();
      const token = this.store.createToken({
        scope: 'project',
        hash: hashToken(value),
        projectId: project.id,
        access: input.access,
        label,
        expiresAt,
      });
      this.store.appendAudit({
        tokenId: actor.tokenId,
        action: 'token.issue',
        targetKind: 'token',
        targetId: token.id,
        detail: { projectId: project.id, access: input.access, expiresAt },
      });
      return { token: tokenInfo(token), value };
    });
  }

  private parseExpiry(raw: string | null | undefined): string | null {
    if (raw === undefined || raw === null || raw === '') return null;
    const at = new Date(raw);
    if (typeof raw !== 'string' || Number.isNaN(at.getTime())) {
      throw new ValidationError('invalid_expiry', 'expiresAt must be an ISO 8601 date-time');
    }
    if (at.getTime() <= this.now().getTime()) {
      throw new ValidationError('invalid_expiry', 'expiresAt must be in the future');
    }
    return at.toISOString();
  }

  /** Revokes a token (admin only; for leak response). Idempotent. */
  revoke(actor: Principal, tokenId: string): TokenInfo {
    requireAdmin(actor);
    return transaction(this.store.db, () => {
      const token = this.store.getToken(tokenId);
      if (!token) throw new ValidationError('not_found', 'token not found');
      if (token.revokedAt === null) {
        this.store.revokeToken(token.id);
        this.store.appendAudit({
          tokenId: actor.tokenId,
          action: 'token.revoke',
          targetKind: 'token',
          targetId: token.id,
        });
      }
      return tokenInfo(this.store.getToken(token.id) as Token);
    });
  }

  /** Lists token records (admin only), optionally of one project. */
  list(actor: Principal, projectId?: string): TokenInfo[] {
    requireAdmin(actor);
    return this.store.listTokens(projectId).map(tokenInfo);
  }

  /** Issues an admin token after a successful password login (see `AdminLogin`). */
  issueAdminToken(): IssuedToken {
    const value = generateTokenValue();
    const expiresAt = new Date(this.now().getTime() + ADMIN_TOKEN_TTL_MS).toISOString();
    return transaction(this.store.db, () => {
      const token = this.store.createToken({ scope: 'admin', hash: hashToken(value), label: 'admin login', expiresAt });
      this.store.appendAudit({ tokenId: token.id, action: 'admin.login', targetKind: 'token', targetId: token.id });
      return { token: tokenInfo(token), value };
    });
  }

  /** Revokes every admin token; called at server start so a password change takes effect (spec §5-1). */
  revokeAllAdminTokens(): void {
    this.store.revokeAllAdminTokens();
  }

  /**
   * The principal a bearer token value stands for, or null if it is unknown, expired or revoked.
   * Where admin tokens are accepted is decided by the caller (entry point).
   */
  authenticate(value: string): Principal | null {
    if (!value.startsWith(TOKEN_PREFIX)) return null;
    const token = this.store.getTokenByHash(hashToken(value));
    if (!token || token.revokedAt !== null) return null;
    const now = this.now();
    if (token.expiresAt !== null && new Date(token.expiresAt).getTime() <= now.getTime()) return null;
    if (token.lastUsedAt === null || now.getTime() - new Date(token.lastUsedAt).getTime() >= TOUCH_INTERVAL_MS) {
      this.store.touchToken(token.id);
    }
    if (token.scope === 'admin') return { kind: 'admin', tokenId: token.id };
    return {
      kind: 'project',
      tokenId: token.id,
      projectId: token.projectId as string,
      access: token.access as Access,
    };
  }
}
