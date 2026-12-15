// Shared setup for the auth and HTTP tests (not a test file itself).
import { ContentService } from '../domain/items.ts';
import { MEMORY, openDatabase } from '../storage/db.ts';
import { ValidationError } from '../storage/errors.ts';
import { DEFAULT_LIMITS } from '../storage/limits.ts';
import { type Access, Store } from '../storage/store.ts';
import { AdminLogin } from './admin.ts';
import { GuardedContent } from './guarded-content.ts';
import { AccessControl } from './permissions.ts';
import { ANONYMOUS, type Principal, TokenService } from './tokens.ts';

/** The spec §8-1 line format; fail2ban's `failregex` is `^\S+ hcs auth_failed ip=<HOST> kind=\S+ path=\S+$`. */
export const AUTH_FAILURE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z hcs auth_failed ip=(\S+) kind=(admin_login|bearer) path=(\S+)$/;

export const ADMIN_PASSWORD = 'correct horse battery';

export const isCode = (code: string) => (error: unknown) => error instanceof ValidationError && error.code === code;

/** An in-memory service with a controllable clock and the repositories and tokens of the permission matrix. */
export function authFixture() {
  const clock = { ms: Date.UTC(2026, 11, 14, 0, 0, 0) };
  const now = () => new Date(clock.ms);
  const store = new Store(openDatabase(MEMORY), { limits: { ...DEFAULT_LIMITS }, now: () => now().toISOString() });
  const tokens = new TokenService(store, { now });
  const access = new AccessControl(store);
  const guarded = new GuardedContent(new ContentService(store), access);
  const delays: number[] = [];
  const adminLogin = new AdminLogin({
    password: ADMIN_PASSWORD,
    tokens,
    delay: async (ms) => {
      delays.push(ms);
    },
  });
  // The bootstrap admin principal (in production it comes from a password login).
  const admin = tokens.authenticate(tokens.issueAdminToken().value) as Principal;

  const repos = {
    /** Granted `write` to the project. */
    own: store.createRepository({ description: 'own' }).id,
    /** Granted `read` to the project. */
    shared: store.createRepository({ description: 'shared' }).id,
    /** Not granted, private. */
    hidden: store.createRepository({ description: 'hidden' }).id,
    /** Not granted, public. */
    open: store.createRepository({ description: 'open', visibility: 'public' }).id,
  };
  const project = store.createProject({ defaultRepositoryId: repos.own });
  store.setGrant(project.id, repos.own, 'write');
  store.setGrant(project.id, repos.shared, 'read');

  const issue = (accessLevel: Access, expiresAt?: string | null) =>
    tokens.issueProjectToken(admin, { projectId: project.id, access: accessLevel, expiresAt: expiresAt ?? null });
  const readToken = issue('read');
  const writeToken = issue('write');
  const principals = {
    anonymous: ANONYMOUS,
    read: tokens.authenticate(readToken.value) as Principal,
    write: tokens.authenticate(writeToken.value) as Principal,
    admin,
  };

  return {
    clock,
    store,
    tokens,
    access,
    guarded,
    adminLogin,
    delays,
    repos,
    project,
    issue,
    readToken,
    writeToken,
    principals,
  };
}

export const doc = (body = 'hello') => [{ path: 'guide.md', body: `---\ntags: [t]\n---\n${body}\n` }];
