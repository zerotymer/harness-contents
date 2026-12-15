import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AdminLogin, MIN_ADMIN_PASSWORD_LENGTH } from './admin.ts';
import { ADMIN_PASSWORD, authFixture, isCode } from './test-fixture.ts';
import { ADMIN_TOKEN_TTL_MS, hashToken } from './tokens.ts';

/** Every text column of every table, to prove a value never reaches the database. */
function dumpDatabase(f: ReturnType<typeof authFixture>): string {
  const tables = f.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map(({ name }) => JSON.stringify(f.store.db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
}

describe('project tokens', () => {
  test('the value is returned once; only its hash is stored', () => {
    const f = authFixture();
    const issued = f.issue('read');
    assert.match(issued.value, /^hcs_[A-Za-z0-9_-]{43}$/);
    assert.equal('hash' in issued.token, false);
    assert.equal(issued.token.scope, 'project');
    assert.equal(issued.token.access, 'read');
    const dump = dumpDatabase(f);
    assert.ok(!dump.includes(issued.value));
    assert.ok(dump.includes(hashToken(issued.value)));
    assert.ok(f.tokens.list(f.principals.admin).every((token) => !('hash' in token)));
  });

  test('authenticates to the project principal and records use', () => {
    const f = authFixture();
    const issued = f.issue('write');
    assert.deepEqual(f.tokens.authenticate(issued.value), {
      kind: 'project',
      tokenId: issued.token.id,
      projectId: f.project.id,
      access: 'write',
    });
    assert.notEqual(f.store.getToken(issued.token.id)?.lastUsedAt, null);
    assert.equal(f.tokens.authenticate('hcs_unknown'), null);
    assert.equal(f.tokens.authenticate(''), null);
    assert.equal(f.tokens.authenticate(issued.value.toUpperCase()), null);
  });

  test('expiry is fixed at creation and enforced; none means it never expires', () => {
    const f = authFixture();
    const in1h = new Date(f.clock.ms + 3600_000).toISOString();
    const expiring = f.issue('read', in1h);
    const forever = f.issue('read', null);
    assert.equal(expiring.token.expiresAt, in1h);
    assert.equal(forever.token.expiresAt, null);
    assert.notEqual(f.tokens.authenticate(expiring.value), null);
    f.clock.ms += 3600_000;
    assert.equal(f.tokens.authenticate(expiring.value), null);
    f.clock.ms += 10 * 365 * 24 * 3600_000;
    assert.notEqual(f.tokens.authenticate(forever.value), null);
    // There is no API to change an expiry (spec §5-2): only issue and revoke.
    assert.equal('setExpiry' in f.tokens, false);
  });

  test('rejects past or malformed expiry, bad access and unknown projects', () => {
    const f = authFixture();
    assert.throws(() => f.issue('read', new Date(f.clock.ms).toISOString()), isCode('invalid_expiry'));
    assert.throws(() => f.issue('read', 'tomorrow'), isCode('invalid_expiry'));
    assert.throws(
      () => f.tokens.issueProjectToken(f.principals.admin, { projectId: f.project.id, access: 'admin' as 'read' }),
      isCode('invalid_access'),
    );
    assert.throws(
      () =>
        f.tokens.issueProjectToken(f.principals.admin, {
          projectId: '00000000-0000-4000-8000-000000000000',
          access: 'read',
        }),
      isCode('not_found'),
    );
  });

  test('revocation is immediate and idempotent', () => {
    const f = authFixture();
    const issued = f.issue('write');
    const revoked = f.tokens.revoke(f.principals.admin, issued.token.id);
    assert.notEqual(revoked.revokedAt, null);
    assert.equal(f.tokens.authenticate(issued.value), null);
    assert.equal(f.tokens.revoke(f.principals.admin, issued.token.id).revokedAt, revoked.revokedAt);
  });

  test('only the admin issues, lists and revokes; both are audited without values', () => {
    const f = authFixture();
    for (const who of ['anonymous', 'read', 'write'] as const) {
      const actor = f.principals[who];
      assert.throws(
        () => f.tokens.issueProjectToken(actor, { projectId: f.project.id, access: 'read' }),
        isCode('not_found'),
      );
      assert.throws(() => f.tokens.revoke(actor, f.readToken.token.id), isCode('not_found'));
      assert.throws(() => f.tokens.list(actor), isCode('not_found'));
    }
    const issued = f.issue('read');
    f.tokens.revoke(f.principals.admin, issued.token.id);
    const actions = f.store.listAudit().map((entry) => `${entry.action}:${entry.targetId}`);
    assert.ok(actions.includes(`token.issue:${issued.token.id}`));
    assert.ok(actions.includes(`token.revoke:${issued.token.id}`));
    assert.ok(!JSON.stringify(f.store.listAudit()).includes(issued.value));
  });
});

describe('admin tokens and login (spec §5-1)', () => {
  test('a login issues a 12-hour admin token', async () => {
    const f = authFixture();
    const issued = await f.adminLogin.login(ADMIN_PASSWORD);
    assert.ok(issued);
    assert.equal(issued.token.scope, 'admin');
    assert.equal(issued.token.expiresAt, new Date(f.clock.ms + ADMIN_TOKEN_TTL_MS).toISOString());
    assert.equal(f.tokens.authenticate(issued.value)?.kind, 'admin');
    assert.deepEqual(f.delays, []);
    f.clock.ms += ADMIN_TOKEN_TTL_MS;
    assert.equal(f.tokens.authenticate(issued.value), null);
  });

  test('a wrong password fails after the fixed delay', async () => {
    const f = authFixture();
    for (const attempt of ['wrong password', `${ADMIN_PASSWORD} `, '', undefined, 42, null]) {
      assert.equal(await f.adminLogin.login(attempt), null);
    }
    assert.deepEqual(f.delays, [1000, 1000, 1000, 1000, 1000, 1000]);
  });

  test('a missing or short password disables login, with a reason', async () => {
    const f = authFixture();
    for (const password of [null, undefined, '', 'x'.repeat(MIN_ADMIN_PASSWORD_LENGTH - 1), '한국어비번칠자']) {
      const login = new AdminLogin({ password, tokens: f.tokens, delay: async () => {} });
      assert.equal(login.enabled, false);
      assert.match(login.disabledReason ?? '', /admin login is disabled/);
      assert.equal(await login.login(password), null);
    }
    const ok = new AdminLogin({ password: '한국어비밀번호여덟', tokens: f.tokens });
    assert.equal(ok.enabled, true);
    assert.equal(ok.disabledReason, null);
  });

  test('a restart revokes every admin token but no project token', async () => {
    const f = authFixture();
    const issued = await f.adminLogin.login(ADMIN_PASSWORD);
    f.tokens.revokeAllAdminTokens();
    assert.equal(f.tokens.authenticate(issued?.value ?? ''), null);
    assert.notEqual(f.tokens.authenticate(f.writeToken.value), null);
  });
});
