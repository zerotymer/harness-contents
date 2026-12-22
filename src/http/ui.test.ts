import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { ClientIpResolver } from '../auth/client-ip.ts';
import { Logger } from '../auth/log.ts';
import { authFixture, doc } from '../auth/test-fixture.ts';
import { createApp } from './app.ts';

type Who = 'anonymous' | 'read' | 'write' | 'admin';
type Json = Record<string, any>;

function setup() {
  const f = authFixture();
  const lines: string[] = [];
  const app = createApp({
    auth: {
      tokens: f.tokens,
      logger: new Logger({ write: (line) => lines.push(line) }),
      ip: new ClientIpResolver([]),
      remoteAddress: () => '203.0.113.5',
    },
    adminLogin: f.adminLogin,
    content: f.guarded,
    maxRequestBytes: f.store.limits.maxRequestBytes,
  });
  const tokenOf: Record<Who, string | undefined> = {
    anonymous: undefined,
    read: f.readToken.value,
    write: f.writeToken.value,
    admin: f.tokens.issueAdminToken().value,
  };
  const request = (
    token: string | undefined,
    method: string,
    path: string,
    init: { body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...init.headers };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    let body: string | undefined;
    if (init.body !== undefined) {
      body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
      headers['content-type'] ??= 'application/json';
    }
    return app.request(path, { method, headers, ...(body === undefined ? {} : { body }) });
  };
  const call = (who: Who, method: string, path: string, init?: { body?: unknown; headers?: Record<string, string> }) =>
    request(tokenOf[who], method, path, init);
  /** Calls and checks the status; returns the JSON body (or null for an empty one). */
  const ok = async (
    who: Who,
    method: string,
    path: string,
    status: number,
    init?: { body?: unknown; headers?: Record<string, string> },
  ): Promise<Json> => {
    const res = await call(who, method, path, init);
    const text = await res.text();
    assert.equal(res.status, status, `${who} ${method} ${path}: ${text}`);
    return text === '' ? (null as unknown as Json) : (JSON.parse(text) as Json);
  };
  return { ...f, app, lines, request, call, ok, tokenOf };
}

async function snapshot(res: Response) {
  return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
}

const guidance = (body: string) => ({ kind: 'guidance', files: doc(body) });

describe('web UI admin API: only the admin', () => {
  test('every management endpoint is the uniform 404 for anyone but the admin', async () => {
    const s = setup();
    const missing = await snapshot(await s.call('write', 'GET', `/v1/repos/${randomUUID()}/items/${randomUUID()}`));
    const pid = s.project.id;
    const rid = s.repos.own;
    const item = s.guarded.createItem(s.principals.admin, { repositoryId: rid, ...guidance('x'), kind: 'guidance' });
    const calls: [string, string, unknown?][] = [
      ['GET', '/ui/api/admin/projects'],
      ['POST', '/ui/api/admin/projects', {}],
      ['GET', `/ui/api/admin/projects/${pid}`],
      ['PATCH', `/ui/api/admin/projects/${pid}`, { description: 'x' }],
      ['GET', '/ui/api/admin/repos'],
      ['POST', '/ui/api/admin/repos', {}],
      ['GET', `/ui/api/admin/repos/${rid}`],
      ['PATCH', `/ui/api/admin/repos/${rid}`, { visibility: 'public' }],
      ['DELETE', `/ui/api/admin/repos/${rid}`],
      ['POST', `/ui/api/admin/repos/${rid}/restore`],
      ['GET', '/ui/api/admin/grants'],
      ['PUT', `/ui/api/admin/grants/${pid}/${s.repos.hidden}`, { access: 'write' }],
      ['DELETE', `/ui/api/admin/grants/${pid}/${rid}`],
      ['GET', '/ui/api/admin/tokens'],
      ['POST', '/ui/api/admin/tokens', { project_id: pid, access: 'write' }],
      ['POST', `/ui/api/admin/tokens/${s.writeToken.token.id}/revoke`],
      ['GET', '/ui/api/admin/items/deleted'],
      ['POST', `/ui/api/admin/repos/${rid}/items/${item.item.id}/restore`],
      ['GET', '/ui/api/admin/does-not-exist'],
    ];
    for (const who of ['anonymous', 'read', 'write'] as Who[]) {
      for (const [method, path, body] of calls) {
        const res = await s.call(who, method, path, body === undefined ? {} : { body });
        assert.deepEqual(await snapshot(res), missing, `${who} ${method} ${path}`);
      }
    }
    // Nothing changed: no project, repository, grant or token was made or altered.
    assert.equal(s.store.listProjectIds().length, 1);
    assert.equal(s.store.getRepository(rid)?.visibility, 'private');
    assert.equal(s.store.getRepository(rid)?.deletedAt, null);
    assert.equal(s.store.getToken(s.writeToken.token.id)?.revokedAt, null);
    assert.equal(s.store.listGrants(pid).length, 2);
    // Valid tokens denied management are not authentication failures.
    assert.deepEqual(s.lines, []);
  });

  test('admin tokens stay out of REST while working in the web UI API', async () => {
    const s = setup();
    assert.equal((await s.call('admin', 'GET', `/v1/repos/${s.repos.own}/items/${randomUUID()}`)).status, 404);
    await s.ok('admin', 'GET', '/ui/api/admin/projects', 200);
  });

  test('responses are not cached', async () => {
    const s = setup();
    const res = await s.call('admin', 'GET', '/ui/api/admin/repos');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});

describe('web UI admin API: projects', () => {
  test('creating a project creates its default repository, granted with write', async () => {
    const s = setup();
    const body = await s.ok('admin', 'POST', '/ui/api/admin/projects', 201, {
      body: { description: ' Team A ', aliases: ['team-a', 'Team A'] },
    });
    const { project, repository, grant } = body;
    assert.equal(project.description, 'Team A');
    assert.deepEqual(project.aliases, ['team-a', 'Team A']);
    assert.equal(project.default_repository_id, repository.id);
    assert.equal(repository.visibility, 'private');
    assert.deepEqual(
      { project_id: grant.project_id, repository_id: grant.repository_id, access: grant.access },
      { project_id: project.id, repository_id: repository.id, access: 'write' },
    );

    const detail = await s.ok('admin', 'GET', `/ui/api/admin/projects/${project.id}`, 200);
    assert.deepEqual(
      detail.grants.map((g: Json) => [g.repository_id, g.access]),
      [[repository.id, 'write']],
    );
    const list = await s.ok('admin', 'GET', '/ui/api/admin/projects', 200);
    assert.deepEqual(list.projects.map((p: Json) => p.id).sort(), [s.project.id, project.id].sort());

    // A write token of the new project can write to the default repository at once.
    const issued = await s.ok('admin', 'POST', '/ui/api/admin/tokens', 201, {
      body: { project_id: project.id, access: 'write' },
    });
    const res = await s.request(issued.value, 'POST', `/ui/api/repos/${repository.id}/items`, {
      body: guidance('first'),
    });
    assert.equal(res.status, 201);
    // ...and forking without repository_id lands there too.
    const created = (await res.json()) as Json;
    const forked = await s.request(issued.value, 'POST', `/v1/repos/${repository.id}/items/${created.item_id}/fork`);
    assert.equal(((await forked.json()) as Json).repository_id, repository.id);
  });

  test('project description and aliases can be changed; bad input is a 400; unknown ids are 404', async () => {
    const s = setup();
    const { project } = await s.ok('admin', 'PATCH', `/ui/api/admin/projects/${s.project.id}`, 200, {
      body: { description: 'renamed', aliases: ['p1'] },
    });
    assert.equal(project.description, 'renamed');
    assert.deepEqual(project.aliases, ['p1']);
    const bad = await s.ok('admin', 'PATCH', `/ui/api/admin/projects/${s.project.id}`, 400, {
      body: { aliases: ['bad/alias'] },
    });
    assert.equal(bad.code, 'invalid_alias');
    const long = await s.ok('admin', 'POST', '/ui/api/admin/projects', 400, {
      body: { description: 'x'.repeat(1001) },
    });
    assert.equal(long.code, 'invalid_description');
    await s.ok('admin', 'GET', `/ui/api/admin/projects/${randomUUID()}`, 404);
    await s.ok('admin', 'GET', '/ui/api/admin/projects/not-a-uuid', 404);
  });
});

describe('web UI admin API: repositories', () => {
  test('create, change visibility, description and aliases', async () => {
    const s = setup();
    const { repository } = await s.ok('admin', 'POST', '/ui/api/admin/repos', 201, {
      body: { visibility: 'private', description: 'shared docs', aliases: ['Docs'] },
    });
    assert.equal(repository.visibility, 'private');
    assert.deepEqual(repository.aliases, ['Docs']);
    const item = s.guarded.createItem(s.principals.admin, {
      repositoryId: repository.id,
      ...guidance('x'),
      kind: 'guidance',
    });
    const itemPath = `/ui/api/repos/${repository.id}/items/${item.item.id}`;
    assert.equal((await s.call('anonymous', 'GET', itemPath)).status, 404);

    const changed = await s.ok('admin', 'PATCH', `/ui/api/admin/repos/${repository.id}`, 200, {
      body: { visibility: 'public', description: 'open docs', aliases: [] },
    });
    assert.equal(changed.repository.visibility, 'public');
    assert.equal(changed.repository.description, 'open docs');
    assert.deepEqual(changed.repository.aliases, []);
    // Public now: anyone may read, through the web UI API and REST alike.
    assert.equal((await s.call('anonymous', 'GET', itemPath)).status, 200);
    assert.equal((await s.call('anonymous', 'GET', `/v1/repos/${repository.id}/items/${item.item.id}`)).status, 200);

    const bad = await s.ok('admin', 'POST', '/ui/api/admin/repos', 400, { body: { visibility: 'secret' } });
    assert.equal(bad.code, 'invalid_visibility');
  });

  test('soft delete hides the repository from everyone but the admin; restore brings it back', async () => {
    const s = setup();
    const item = s.guarded.createItem(s.principals.admin, {
      repositoryId: s.repos.own,
      ...guidance('x'),
      kind: 'guidance',
    });
    const itemPath = `/ui/api/repos/${s.repos.own}/items/${item.item.id}`;
    await s.ok('write', 'GET', itemPath, 200);

    const deleted = await s.ok('admin', 'DELETE', `/ui/api/admin/repos/${s.repos.own}`, 200);
    assert.notEqual(deleted.repository.deleted_at, null);
    await s.ok('write', 'GET', itemPath, 404);
    await s.ok('write', 'POST', `/ui/api/repos/${s.repos.own}/items`, 404, { body: guidance('y') });
    const live = await s.ok('admin', 'GET', '/ui/api/admin/repos', 200);
    assert.ok(!live.repositories.some((r: Json) => r.id === s.repos.own));
    const all = await s.ok('admin', 'GET', '/ui/api/admin/repos?include_deleted=true', 200);
    assert.ok(all.repositories.some((r: Json) => r.id === s.repos.own));
    // The admin still sees it by UUID.
    await s.ok('admin', 'GET', `/ui/api/admin/repos/${s.repos.own}`, 200);

    const restored = await s.ok('admin', 'POST', `/ui/api/admin/repos/${s.repos.own}/restore`, 200);
    assert.equal(restored.repository.deleted_at, null);
    await s.ok('write', 'GET', itemPath, 200);
  });
});

describe('web UI admin API: grants', () => {
  test('adding, changing and removing a grant changes what the project may do', async () => {
    const s = setup();
    const hiddenItem = s.guarded.createItem(s.principals.admin, {
      repositoryId: s.repos.hidden,
      ...guidance('x'),
      kind: 'guidance',
    });
    const itemPath = `/ui/api/repos/${s.repos.hidden}/items/${hiddenItem.item.id}`;
    await s.ok('write', 'GET', itemPath, 404);

    const { grant } = await s.ok('admin', 'PUT', `/ui/api/admin/grants/${s.project.id}/${s.repos.hidden}`, 200, {
      body: { access: 'read' },
    });
    assert.equal(grant.access, 'read');
    await s.ok('write', 'GET', itemPath, 200);
    await s.ok('write', 'DELETE', itemPath, 404);

    await s.ok('admin', 'PUT', `/ui/api/admin/grants/${s.project.id}/${s.repos.hidden}`, 200, {
      body: { access: 'write' },
    });
    const listed = await s.ok('admin', 'GET', `/ui/api/admin/grants?repository=${s.repos.hidden}`, 200);
    assert.deepEqual(
      listed.grants.map((g: Json) => [g.project_id, g.access]),
      [[s.project.id, 'write']],
    );
    await s.ok('write', 'DELETE', itemPath, 204);

    await s.ok('admin', 'DELETE', `/ui/api/admin/grants/${s.project.id}/${s.repos.hidden}`, 204);
    await s.ok('write', 'GET', `/ui/api/repos/${s.repos.shared}/items/${randomUUID()}`, 404);
    await s.ok('admin', 'DELETE', `/ui/api/admin/grants/${s.project.id}/${s.repos.hidden}`, 404);
    const bad = await s.ok('admin', 'PUT', `/ui/api/admin/grants/${s.project.id}/${s.repos.hidden}`, 400, {
      body: { access: 'admin' },
    });
    assert.equal(bad.code, 'invalid_access');
    await s.ok('admin', 'PUT', `/ui/api/admin/grants/${randomUUID()}/${s.repos.hidden}`, 404, {
      body: { access: 'read' },
    });
    await s.ok('admin', 'PUT', `/ui/api/admin/grants/${s.project.id}/${randomUUID()}`, 404, {
      body: { access: 'read' },
    });
  });
});

describe('web UI admin API: tokens', () => {
  test('issue shows the value once; lists never carry values or hashes; revoke stops the token', async () => {
    const s = setup();
    const expiresAt = new Date(s.clock.ms + 7 * 24 * 3600_000).toISOString();
    const issued = await s.ok('admin', 'POST', '/ui/api/admin/tokens', 201, {
      body: { project_id: s.project.id, access: 'read', label: 'ci', expires_at: expiresAt },
    });
    assert.match(issued.value, /^hcs_/);
    assert.equal(issued.token.expires_at, expiresAt);
    assert.equal(issued.token.label, 'ci');
    assert.equal((await s.request(issued.value, 'GET', '/ui/api/me')).status, 200);

    const listed = await s.call('admin', 'GET', `/ui/api/admin/tokens?project=${s.project.id}`);
    const text = await listed.text();
    assert.ok(!text.includes(issued.value));
    assert.ok(!text.includes('hash'));
    const tokens = (JSON.parse(text) as Json).tokens as Json[];
    assert.deepEqual(
      tokens.map((t) => t.id).sort(),
      [s.readToken.token.id, s.writeToken.token.id, issued.token.id].sort(),
    );

    const revoked = await s.ok('admin', 'POST', `/ui/api/admin/tokens/${issued.token.id}/revoke`, 200);
    assert.notEqual(revoked.token.revoked_at, null);
    assert.equal((await s.request(issued.value, 'GET', '/ui/api/me')).status, 404);
    await s.ok('admin', 'POST', `/ui/api/admin/tokens/${randomUUID()}/revoke`, 404);
    await s.ok('admin', 'POST', '/ui/api/admin/tokens/nope/revoke', 404);
  });

  test('the expiry is fixed at issuance and must be in the future; unlimited is allowed', async () => {
    const s = setup();
    const unlimited = await s.ok('admin', 'POST', '/ui/api/admin/tokens', 201, {
      body: { project_id: s.project.id, access: 'write' },
    });
    assert.equal(unlimited.token.expires_at, null);
    const past = await s.ok('admin', 'POST', '/ui/api/admin/tokens', 400, {
      body: { project_id: s.project.id, access: 'write', expires_at: '2020-01-01T00:00:00Z' },
    });
    assert.equal(past.code, 'invalid_expiry');
    const bad = await s.ok('admin', 'POST', '/ui/api/admin/tokens', 400, {
      body: { project_id: s.project.id, access: 'owner' },
    });
    assert.equal(bad.code, 'invalid_access');
    await s.ok('admin', 'POST', '/ui/api/admin/tokens', 400, { body: { access: 'read' } });
    await s.ok('admin', 'POST', '/ui/api/admin/tokens', 404, { body: { project_id: randomUUID(), access: 'read' } });

    // The token stops working when it expires.
    const shortLived = await s.ok('admin', 'POST', '/ui/api/admin/tokens', 201, {
      body: { project_id: s.project.id, access: 'read', expires_at: new Date(s.clock.ms + 60_000).toISOString() },
    });
    assert.equal((await s.request(shortLived.value, 'GET', '/ui/api/me')).status, 200);
    s.clock.ms += 60_000;
    assert.equal((await s.request(shortLived.value, 'GET', '/ui/api/me')).status, 404);
  });
});

describe('web UI admin API: deleted items', () => {
  test('only the admin lists, reads and restores soft-deleted items', async () => {
    const s = setup();
    const created = await s.ok('write', 'POST', `/ui/api/repos/${s.repos.own}/items`, 201, { body: guidance('gone') });
    const itemPath = `/ui/api/repos/${s.repos.own}/items/${created.item_id}`;
    await s.ok('write', 'DELETE', itemPath, 204);

    await s.ok('write', 'GET', itemPath, 404);
    await s.ok('write', 'GET', `${itemPath}?include_deleted=true`, 404);
    await s.ok('admin', 'GET', itemPath, 404);
    const read = await s.ok('admin', 'GET', `${itemPath}?include_deleted=true`, 200);
    assert.equal(read.item_id, created.item_id);
    const file = await s.call('admin', 'GET', `${itemPath}/files/guide.md?include_deleted=true`);
    assert.match(await file.text(), /gone/);

    const deleted = await s.ok('admin', 'GET', '/ui/api/admin/items/deleted', 200);
    assert.deepEqual(
      deleted.items.map((i: Json) => [i.item_id, i.address]),
      [[created.item_id, `${s.repos.own}/${created.item_id}`]],
    );
    const search = await s.ok('admin', 'GET', '/ui/api/items?include_deleted=true', 200);
    assert.ok(search.items.some((i: Json) => i.item_id === created.item_id));
    const writeSearch = await s.ok('write', 'GET', '/ui/api/items?include_deleted=true', 200);
    assert.ok(!writeSearch.items.some((i: Json) => i.item_id === created.item_id));

    await s.ok('admin', 'POST', `/ui/api/admin/repos/${s.repos.own}/items/${created.item_id}/restore`, 200);
    await s.ok('write', 'GET', itemPath, 200);
    assert.deepEqual((await s.ok('admin', 'GET', '/ui/api/admin/items/deleted', 200)).items, []);
    await s.ok('admin', 'POST', `/ui/api/admin/repos/${s.repos.own}/items/${randomUUID()}/restore`, 404);
  });
});

describe('web UI content API: same handlers and permissions as REST', () => {
  test('a write token creates, saves, reverts, renames and forks; a read token is refused', async () => {
    const s = setup();
    const created = await s.ok('write', 'POST', `/ui/api/repos/${s.repos.own}/items`, 201, { body: guidance('v1') });
    const base = `/ui/api/repos/${s.repos.own}/items/${created.item_id}`;
    const res = await s.call('write', 'GET', base);
    assert.equal(res.headers.get('etag'), `"${created.item_id}@1"`);
    assert.equal(
      (await s.call('write', 'GET', base, { headers: { 'if-none-match': `"${created.item_id}@1"` } })).status,
      304,
    );

    await s.ok('write', 'PUT', base, 428, { body: guidance('v2') });
    await s.ok('write', 'PUT', base, 200, { body: guidance('v2'), headers: { 'if-match': `"${created.item_id}@1"` } });
    const reverted = await s.ok('write', 'POST', `${base}/revert`, 200, {
      body: { to: 1 },
      headers: { 'if-match': `"${created.item_id}@2"` },
    });
    assert.equal(reverted.rev, 3);
    assert.match(await (await s.call('write', 'GET', `${base}/files/guide.md`)).text(), /v1/);
    await s.ok('write', 'POST', `${base}/revert`, 412, {
      body: { to: 1 },
      headers: { 'if-match': `"${created.item_id}@2"` },
    });

    const history = await s.ok('read', 'GET', `${base}/revisions`, 200);
    assert.deepEqual(
      history.revisions.map((r: Json) => r.rev),
      [3, 2, 1],
    );
    const aliases = await s.ok('write', 'PUT', `${base}/aliases`, 200, { body: { aliases: ['Guide', 'guide'] } });
    assert.deepEqual(aliases.aliases, ['Guide']);

    await s.ok('read', 'PUT', `${base}/aliases`, 404, { body: { aliases: ['x'] } });
    await s.ok('read', 'POST', `${base}/revert`, 404, {
      body: { to: 1 },
      headers: { 'if-match': `"${created.item_id}@3"` },
    });
    await s.ok('read', 'POST', `/ui/api/repos/${s.repos.own}/items`, 404, { body: guidance('x') });

    // Fork into the project's default repository; fork status reports how far the origin moved on.
    const sharedItem = s.guarded.createItem(s.principals.admin, {
      repositoryId: s.repos.shared,
      ...guidance('s1'),
      kind: 'guidance',
    });
    const fork = await s.ok('write', 'POST', `/ui/api/repos/${s.repos.shared}/items/${sharedItem.item.id}/fork`, 201);
    assert.equal(fork.repository_id, s.repos.own);
    s.guarded.saveItem(s.principals.admin, {
      repositoryId: s.repos.shared,
      itemId: sharedItem.item.id,
      ifMatch: `"${sharedItem.item.id}@1"`,
      files: doc('s2'),
    });
    const status = await s.ok('read', 'GET', `/ui/api/repos/${s.repos.own}/items/${fork.item_id}/fork-status`, 200);
    assert.equal(status.fork_status.behind, 1);
    assert.equal(status.fork_status.forked_from.address, `${s.repos.shared}/${sharedItem.item.id}@1`);
    const plain = await s.ok('read', 'GET', `${base}/fork-status`, 200);
    assert.equal(plain.fork_status, null);
  });

  test('anonymous reads only public repositories; /me and /repos describe the token', async () => {
    const s = setup();
    const open = s.guarded.createItem(s.principals.admin, {
      repositoryId: s.repos.open,
      ...guidance('o'),
      kind: 'guidance',
    });
    const own = s.guarded.createItem(s.principals.admin, {
      repositoryId: s.repos.own,
      ...guidance('p'),
      kind: 'guidance',
    });
    await s.ok('anonymous', 'GET', `/ui/api/repos/${s.repos.open}/items/${open.item.id}`, 200);
    await s.ok('anonymous', 'GET', `/ui/api/repos/${s.repos.own}/items/${own.item.id}`, 404);

    assert.deepEqual(await s.ok('anonymous', 'GET', '/ui/api/me', 200), { kind: 'anonymous' });
    const me = await s.ok('write', 'GET', '/ui/api/me', 200);
    assert.equal(me.kind, 'project');
    assert.equal(me.project_id, s.project.id);
    assert.equal(me.access, 'write');
    assert.equal(me.project.default_repository_id, s.repos.own);
    assert.equal((await s.ok('admin', 'GET', '/ui/api/me', 200)).kind, 'admin');

    const repos = await s.ok('read', 'GET', '/ui/api/repos', 200);
    assert.deepEqual(Object.fromEntries(repos.repositories.map((r: Json) => [r.id, r.access])), {
      [s.repos.own]: 'read',
      [s.repos.shared]: 'read',
      [s.repos.open]: 'read',
    });
    const writeRepos = await s.ok('write', 'GET', '/ui/api/repos', 200);
    assert.equal(writeRepos.repositories.find((r: Json) => r.id === s.repos.own).access, 'write');
    assert.equal((await s.ok('admin', 'GET', '/ui/api/repos', 200)).repositories.length, 4);

    const search = await s.ok('anonymous', 'GET', '/ui/api/items', 200);
    assert.deepEqual(
      search.items.map((i: Json) => i.item_id),
      [open.item.id],
    );
    const narrowed = await s.ok('write', 'GET', `/ui/api/items?repository=${s.repos.own}&kind=guidance`, 200);
    assert.deepEqual(
      narrowed.items.map((i: Json) => i.item_id),
      [own.item.id],
    );
  });
});

describe('web UI admin API: audit', () => {
  test('every management change is audited without token values', async () => {
    const s = setup();
    const { project } = await s.ok('admin', 'POST', '/ui/api/admin/projects', 201, {});
    const { repository } = await s.ok('admin', 'POST', '/ui/api/admin/repos', 201, {});
    await s.ok('admin', 'PATCH', `/ui/api/admin/repos/${repository.id}`, 200, { body: { visibility: 'public' } });
    await s.ok('admin', 'PUT', `/ui/api/admin/grants/${project.id}/${repository.id}`, 200, {
      body: { access: 'read' },
    });
    await s.ok('admin', 'DELETE', `/ui/api/admin/grants/${project.id}/${repository.id}`, 204);
    await s.ok('admin', 'DELETE', `/ui/api/admin/repos/${repository.id}`, 200);
    await s.ok('admin', 'DELETE', `/ui/api/admin/repos/${repository.id}`, 200); // idempotent, not audited twice
    await s.ok('admin', 'POST', `/ui/api/admin/repos/${repository.id}/restore`, 200);
    const issued = await s.ok('admin', 'POST', '/ui/api/admin/tokens', 201, {
      body: { project_id: project.id, access: 'read' },
    });
    await s.ok('admin', 'POST', `/ui/api/admin/tokens/${issued.token.id}/revoke`, 200);

    const audit = s.store.listAudit(20).reverse();
    const actions = audit.map((a) => a.action);
    const tail = actions.slice(actions.indexOf('project.create'));
    assert.deepEqual(tail, [
      'project.create',
      'repository.create',
      'repository.update',
      'grant.set',
      'grant.remove',
      'repository.delete',
      'repository.restore',
      'token.issue',
      'token.revoke',
    ]);
    assert.ok(!JSON.stringify(audit).includes(issued.value));
  });
});
