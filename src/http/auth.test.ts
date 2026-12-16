import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ClientIpResolver } from '../auth/client-ip.ts';
import { Logger } from '../auth/log.ts';
import { ADMIN_PASSWORD, AUTH_FAILURE_RE, authFixture } from '../auth/test-fixture.ts';
import { createApp } from './app.ts';
import { MCP_CHALLENGE } from './auth.ts';

function setup(options: { trustedProxies?: string[]; remote?: string } = {}) {
  const f = authFixture();
  const lines: string[] = [];
  const logger = new Logger({ write: (line) => lines.push(line), now: () => new Date(f.clock.ms) });
  const app = createApp({
    auth: {
      tokens: f.tokens,
      logger,
      ip: new ClientIpResolver(options.trustedProxies ?? []),
      remoteAddress: () => options.remote ?? '203.0.113.5',
    },
    adminLogin: f.adminLogin,
    content: f.guarded,
    maxRequestBytes: f.store.limits.maxRequestBytes,
  });
  const get = (path: string, token?: string, headers: Record<string, string> = {}) =>
    app.request(path, {
      headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
    });
  const login = (body: unknown, headers: Record<string, string> = {}) =>
    app.request('/ui/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { ...f, app, lines, get, login };
}

async function snapshot(res: Response) {
  return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
}

describe('admin login endpoint', () => {
  test('returns an admin token for the right password, without logging a failure', async () => {
    const s = setup();
    const res = await s.login({ password: ADMIN_PASSWORD });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = (await res.json()) as { token: string; expiresAt: string };
    assert.match(body.token, /^hcs_/);
    assert.equal(body.expiresAt, new Date(s.clock.ms + 12 * 3600_000).toISOString());
    assert.equal(s.tokens.authenticate(body.token)?.kind, 'admin');
    assert.deepEqual(s.lines, []);
  });

  test('a wrong password is the uniform 404 after the delay, logged as admin_login', async () => {
    const s = setup();
    const notFound = await snapshot(await s.get('/ui/api/nope', s.writeToken.value));
    for (const body of [{ password: 'wrong-password' }, {}, 'not json', { password: ['x'] }]) {
      assert.deepEqual(await snapshot(await s.login(body)), notFound);
    }
    assert.equal(s.delays.length, 4);
    assert.equal(s.lines.length, 4);
    for (const line of s.lines) {
      assert.deepEqual(AUTH_FAILURE_RE.exec(line)?.slice(1), ['203.0.113.5', 'admin_login', '/ui/api/admin/login']);
    }
  });

  test('an oversized body is refused before it is read', async () => {
    const s = setup();
    const res = await s.login({ password: 'x'.repeat(10_000) });
    assert.equal(res.status, 413);
  });
});

describe('bearer authentication', () => {
  test('auth failure, denial and absence share one 404 on REST and the web UI API (spec §5)', async () => {
    const s = setup();
    const expected = await snapshot(await s.get('/v1/repos/unknown', s.writeToken.value));
    assert.equal(expected.status, 404);
    assert.equal(expected.type, 'application/problem+json');
    const revoked = s.issue('read');
    s.tokens.revoke(s.principals.admin, revoked.token.id);
    const expiring = s.issue('read', new Date(s.clock.ms + 1000).toISOString());
    s.clock.ms += 1000;
    const admin = s.tokens.issueAdminToken().value;
    const cases: [string, string | undefined][] = [
      ['/v1/repos/unknown', 'hcs_not-a-real-token'],
      ['/v1/repos/unknown', revoked.value],
      ['/v1/repos/unknown', expiring.value],
      ['/v1/repos/unknown', admin], // admin tokens are for the web UI only
      ['/v1/repos/unknown', undefined],
      ['/ui/api/nope', 'hcs_not-a-real-token'],
      ['/ui/api/nope', s.writeToken.value],
      ['/ui/api/nope', admin],
      ['/nope', undefined],
    ];
    for (const [path, token] of cases) {
      assert.deepEqual(await snapshot(await s.get(path, token)), expected, `${path} ${token?.slice(0, 8)}`);
    }
    const malformed = await s.app.request('/v1/repos/unknown', { headers: { authorization: 'Basic abc' } });
    assert.deepEqual(await snapshot(malformed), expected);
  });

  test('every failure, and only failures, is logged as bearer with the path but no query', async () => {
    const s = setup();
    await s.get('/v1/repos/x?token=leak', 'hcs_wrong');
    await s.get('/v1/repos/x', s.tokens.issueAdminToken().value);
    await s.get('/mcp', 'hcs_wrong');
    await s.get('/v1/repos/x', s.readToken.value);
    await s.get('/v1/repos/x');
    await s.get('/ui/api/x', s.tokens.issueAdminToken().value);
    assert.deepEqual(
      s.lines.map((line) => AUTH_FAILURE_RE.exec(line)?.slice(1)),
      [
        ['203.0.113.5', 'bearer', '/v1/repos/x'],
        ['203.0.113.5', 'bearer', '/v1/repos/x'],
        ['203.0.113.5', 'bearer', '/mcp'],
      ],
    );
  });

  test('MCP answers 401 with the RFC 6750 challenge, also for admin tokens (spec §6-2)', async () => {
    const s = setup();
    for (const token of ['hcs_wrong', s.tokens.issueAdminToken().value]) {
      const res = await s.app.request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), MCP_CHALLENGE);
    }
    const ok = await s.app.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${s.readToken.value}` },
    });
    assert.notEqual(ok.status, 401);
  });

  test('X-Forwarded-For is used only behind a trusted proxy', async () => {
    const direct = setup({ remote: '203.0.113.5' });
    await direct.get('/v1/x', 'hcs_wrong', { 'x-forwarded-for': '6.6.6.6' });
    assert.equal(AUTH_FAILURE_RE.exec(direct.lines[0] as string)?.[1], '203.0.113.5');
    const proxied = setup({ remote: '10.0.0.1', trustedProxies: ['10.0.0.1'] });
    await proxied.get('/v1/x', 'hcs_wrong', { 'x-forwarded-for': '198.51.100.7' });
    assert.equal(AUTH_FAILURE_RE.exec(proxied.lines[0] as string)?.[1], '198.51.100.7');
  });

  test('no log line ever carries a token, password or body', async () => {
    const s = setup();
    const secrets = [s.writeToken.value, s.readToken.value, ADMIN_PASSWORD, 'wrong-password-value', 'BODY-TEXT'];
    await s.login({ password: 'wrong-password-value', note: 'BODY-TEXT' });
    await s.login({ password: ADMIN_PASSWORD });
    const revoked = s.issue('write');
    s.tokens.revoke(s.principals.admin, revoked.token.id);
    secrets.push(revoked.value);
    await s.get('/v1/x', revoked.value);
    await s.app.request('/v1/x', { method: 'POST', headers: { authorization: 'Bearer hcs_bogus' }, body: 'BODY-TEXT' });
    assert.ok(s.lines.length >= 3);
    for (const line of s.lines) {
      for (const secret of secrets) assert.ok(!line.includes(secret), `log leaks a secret: ${line}`);
    }
  });
});
