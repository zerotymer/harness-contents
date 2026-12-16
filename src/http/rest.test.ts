import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { ClientIpResolver } from '../auth/client-ip.ts';
import { Logger } from '../auth/log.ts';
import { authFixture } from '../auth/test-fixture.ts';
import { createApp } from './app.ts';

type Who = 'anonymous' | 'read' | 'write' | 'admin';
type RepoName = 'own' | 'shared' | 'hidden' | 'open';
const REPOS: RepoName[] = ['own', 'shared', 'hidden', 'open'];

/** Spec §5: who may read and write which repository of the fixture. */
const CAN_READ: Record<Who, RepoName[]> = {
  anonymous: ['open'],
  read: ['own', 'shared', 'open'],
  write: ['own', 'shared', 'open'],
  admin: [], // admin tokens are refused by REST
};
const CAN_WRITE: Record<Who, RepoName[]> = { anonymous: [], read: [], write: ['own'], admin: [] };

const guide = (body: string, frontmatter = 'tags: [Guide]') => [
  { path: 'guide.md', body: `---\n${frontmatter}\n---\n${body}\n` },
];

function setup(options: { maxRequestBytes?: number } = {}) {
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
    maxRequestBytes: options.maxRequestBytes ?? f.store.limits.maxRequestBytes,
  });
  const tokenOf: Record<Who, string | undefined> = {
    anonymous: undefined,
    read: f.readToken.value,
    write: f.writeToken.value,
    admin: f.tokens.issueAdminToken().value,
  };
  const call = (
    who: Who,
    method: string,
    path: string,
    init: { body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...init.headers };
    const token = tokenOf[who];
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    let body: string | undefined;
    if (init.body !== undefined) {
      body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
      headers['content-type'] ??= 'application/json';
    }
    return app.request(path, { method, headers, ...(body === undefined ? {} : { body }) });
  };

  // One guidance item per repository (created by the admin, who may write anywhere), and a skill in `own`.
  const items = {} as Record<RepoName, string>;
  for (const name of REPOS) {
    items[name] = f.guarded.createItem(f.principals.admin, {
      repositoryId: f.repos[name],
      kind: 'guidance',
      files: guide(`${name} v1`, `tags: [Guide]\nversion: 1.0.0\nteam: ${name}`),
      aliases: [`${name}-guide`],
    }).item.id;
  }
  f.guarded.saveItem(f.principals.admin, {
    repositoryId: f.repos.own,
    itemId: items.own,
    ifMatch: `"${items.own}@1"`,
    files: guide('own v2', 'tags: [Guide, Second]\nversion: 2.0.0\nteam: own'),
  });
  const skill = f.guarded.createItem(f.principals.admin, {
    repositoryId: f.repos.own,
    kind: 'skill',
    files: [
      { path: 'SKILL.md', body: '---\nname: Runner\ndescription: runs things\n---\nUse scripts/run.js\n' },
      { path: 'scripts/run.js', body: 'console.log("hi");\n' },
    ],
  }).item.id;

  const itemPath = (repo: RepoName, ref = '') => `/v1/repos/${f.repos[repo]}/items/${items[repo]}${ref}`;
  return { ...f, app, lines, call, items, skill, itemPath };
}

async function snapshot(res: Response) {
  return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
}

/** The body every 404 has: missing, hidden and denied look the same (spec §5). */
async function uniform404(s: ReturnType<typeof setup>) {
  const res = await s.call('write', 'GET', `/v1/repos/${randomUUID()}/items/${randomUUID()}`);
  const snap = await snapshot(res);
  assert.equal(snap.status, 404);
  assert.equal(snap.type, 'application/problem+json');
  return snap;
}

describe('REST reads: permission matrix', () => {
  test('item metadata, files and revisions follow spec §5 for every principal and repository', async () => {
    const s = setup();
    const missing = await uniform404(s);
    for (const who of ['anonymous', 'read', 'write', 'admin'] as Who[]) {
      for (const repo of REPOS) {
        const allowed = CAN_READ[who].includes(repo);
        for (const path of [s.itemPath(repo), s.itemPath(repo, '/files/guide.md'), s.itemPath(repo, '/revisions')]) {
          const snap = await snapshot(await s.call(who, 'GET', path));
          if (allowed) assert.equal(snap.status, 200, `${who} ${path}`);
          else assert.deepEqual(snap, missing, `${who} ${path}`);
        }
      }
    }
  });

  test('item metadata: file list with path, sha256, size and script_lang; ETag per revision', async () => {
    const s = setup();
    const res = await s.call('read', 'GET', `/v1/repos/${s.repos.own}/items/${s.skill}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('etag'), `"${s.skill}@1"`);
    assert.equal(res.headers.get('cache-control'), 'private, no-cache');
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.address, `${s.repos.own}/${s.skill}`);
    assert.equal(body.resolved_address, `${s.repos.own}/${s.skill}@1`);
    assert.equal(body.kind, 'skill');
    assert.deepEqual(body.aliases, ['Runner']);
    assert.deepEqual(
      (body.files as Record<string, unknown>[]).map(({ path, size, script_lang }) => ({ path, size, script_lang })),
      [
        { path: 'scripts/run.js', size: 19, script_lang: 'js' },
        { path: 'SKILL.md', size: 65, script_lang: null },
      ],
    );
    for (const file of body.files as { sha256: string }[]) assert.match(file.sha256, /^[0-9a-f]{64}$/);
  });

  test('@ref selects latest, a revision number or a version tag', async () => {
    const s = setup();
    const read = async (ref: string) => {
      const res = await s.call('read', 'GET', s.itemPath('own', ref));
      return { status: res.status, etag: res.headers.get('etag'), body: res.status === 200 ? await res.json() : null };
    };
    const id = s.items.own;
    assert.equal((await read('')).etag, `"${id}@2"`);
    assert.equal((await read('@latest')).etag, `"${id}@2"`);
    assert.equal((await read('@1')).etag, `"${id}@1"`);
    assert.equal((await read('@1.0.0')).etag, `"${id}@1"`);
    const v2 = await read('@2.0.0');
    assert.equal(v2.etag, `"${id}@2"`);
    assert.deepEqual((v2.body as { tags: string[] }).tags, ['Guide', 'Second']);
    assert.deepEqual((v2.body as { attributes: unknown }).attributes, { team: 'own' });
    assert.equal((await read('@3')).status, 404);
    assert.equal((await read('@9.9.9')).status, 404);
    assert.equal((await read('@bad/ref')).status, 404); // not a route at all
    const bad = await s.call('read', 'GET', s.itemPath('own', '@a%40b'));
    assert.equal(bad.status, 400);
    assert.equal(bad.headers.get('content-type'), 'application/problem+json');
  });

  test('file bodies are text/plain UTF-8, paths case-insensitive, nested paths allowed', async () => {
    const s = setup();
    const res = await s.call('read', 'GET', `/v1/repos/${s.repos.own}/items/${s.skill}/files/SCRIPTS/Run.JS`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('etag'), `"${s.skill}@1"`);
    assert.equal(await res.text(), 'console.log("hi");\n');
    const old = await s.call('read', 'GET', s.itemPath('own', '@1/files/guide.md'));
    assert.match(await old.text(), /own v1/);
    const missing = await s.call('read', 'GET', s.itemPath('own', '/files/nope.md'));
    assert.deepEqual(await snapshot(missing), await uniform404(s));
  });

  test('file paths with .., absolute paths and backslashes are rejected', async () => {
    const s = setup();
    for (const path of [
      '..%2Fguide.md',
      'a%2F..%2Fguide.md',
      '%2Fetc%2Fpasswd',
      'C:%2Fx',
      'a%5Cb',
      'a%2F%2Fb',
      '.%2Fguide.md',
    ]) {
      const res = await s.call('read', 'GET', s.itemPath('own', `/files/${path}`));
      assert.equal(res.status, 400, path);
      assert.equal(((await res.json()) as { code: string }).code, 'invalid_path', path);
    }
    // Dot segments in the URL itself are resolved before routing and never reach a file lookup.
    const dotted = await s.call('read', 'GET', `${s.itemPath('own')}/files/../../../x`);
    assert.equal(dotted.status, 404);
  });

  test('revision history, newest first, with version tags', async () => {
    const s = setup();
    const res = await s.call('read', 'GET', s.itemPath('own', '/revisions'));
    assert.equal(res.headers.get('etag'), `"${s.items.own}@2"`);
    const body = (await res.json()) as { address: string; revisions: Record<string, unknown>[] };
    assert.equal(body.address, `${s.repos.own}/${s.items.own}`);
    assert.deepEqual(
      body.revisions.map(({ rev, version, version_tags }) => ({ rev, version, version_tags })),
      [
        { rev: 2, version: '2.0.0', version_tags: ['2.0.0'] },
        { rev: 1, version: '1.0.0', version_tags: ['1.0.0'] },
      ],
    );
    const withRef = await s.call('read', 'GET', s.itemPath('own', '@1/revisions'));
    assert.equal(withRef.status, 400);
  });

  test('If-None-Match answers 304 with the ETag; a different tag gets the body', async () => {
    const s = setup();
    const paths = [
      s.itemPath('own'),
      s.itemPath('own', '/files/guide.md'),
      s.itemPath('own', '/revisions'),
      `/v1/projects/${s.project.id}/items`,
    ];
    for (const path of paths) {
      const first = await s.call('read', 'GET', path);
      const etag = first.headers.get('etag') as string;
      assert.ok(etag, path);
      for (const header of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
        const again = await s.call('read', 'GET', path, { headers: { 'if-none-match': header } });
        assert.equal(again.status, 304, `${path} ${header}`);
        assert.equal(again.headers.get('etag'), etag);
        assert.equal(await again.text(), '');
      }
      const changed = await s.call('read', 'GET', path, { headers: { 'if-none-match': '"stale"' } });
      assert.equal(changed.status, 200, path);
    }
  });
});

describe('REST project listing', () => {
  const list = async (s: ReturnType<typeof setup>, who: Who, query = '', pid = s.project.id) => {
    const res = await s.call(who, 'GET', `/v1/projects/${pid}/items${query}`);
    return { res, body: res.status === 200 ? ((await res.json()) as { items: Record<string, unknown>[] }) : null };
  };

  test('lists the items of granted and public repositories, with complete addresses', async () => {
    const s = setup();
    for (const who of ['read', 'write'] as Who[]) {
      const { res, body } = await list(s, who);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('etag') ?? '', /^"[A-Za-z0-9_-]{43}"$/);
      const ids = new Set(body?.items.map((item) => item.item_id));
      assert.deepEqual(ids, new Set([s.items.own, s.items.shared, s.items.open, s.skill]));
      const own = body?.items.find((item) => item.item_id === s.items.own);
      assert.deepEqual(own, {
        address: `${s.repos.own}/${s.items.own}`,
        repository_id: s.repos.own,
        item_id: s.items.own,
        kind: 'guidance',
        rev: 2,
        version: '2.0.0',
        aliases: ['own-guide'],
      });
    }
  });

  test('filters by kind, alias, tag and attr.<key>', async () => {
    const s = setup();
    const ids = async (query: string) => (await list(s, 'read', query)).body?.items.map((item) => item.item_id);
    assert.deepEqual(await ids('?kind=skill'), [s.skill]);
    assert.deepEqual(await ids('?alias=RUNNER'), [s.skill]);
    assert.deepEqual(await ids('?tag=second'), [s.items.own]);
    assert.deepEqual(await ids('?tag=guide&tag=second'), [s.items.own]);
    assert.deepEqual(await ids('?attr.team=shared'), [s.items.shared]);
    assert.deepEqual(new Set(await ids('?attr.version=1.0.0&kind=guidance')), new Set([s.items.shared, s.items.open]));
    assert.deepEqual(await ids('?attr.team=hidden'), []);
    const bad = await list(s, 'read', '?kind=nope');
    assert.equal(bad.res.status, 400);
  });

  test('only the project’s own tokens may list it; everything else is the uniform 404', async () => {
    const s = setup();
    const missing = await uniform404(s);
    const other = s.store.createProject({ defaultRepositoryId: s.repos.hidden });
    const cases: [Who, string][] = [
      ['anonymous', s.project.id],
      ['admin', s.project.id],
      ['read', other.id],
      ['write', randomUUID()],
      ['write', 'not-a-uuid'],
    ];
    for (const [who, pid] of cases) {
      assert.deepEqual(await snapshot((await list(s, who, '', pid)).res), missing, `${who} ${pid}`);
    }
  });
});

describe('REST writes: permission matrix', () => {
  test('create, save, fork and delete succeed only with write access to the repository', async () => {
    for (const who of ['anonymous', 'read', 'write', 'admin'] as Who[]) {
      for (const repo of REPOS) {
        const s = setup();
        const missing = await uniform404(s);
        const allowed = CAN_WRITE[who].includes(repo);
        const expect = async (res: Response, status: number, what: string) => {
          if (allowed) assert.equal(res.status, status, `${who} ${repo} ${what}: ${await res.clone().text()}`);
          else assert.deepEqual(await snapshot(res), missing, `${who} ${repo} ${what}`);
        };
        await expect(
          await s.call(who, 'POST', `/v1/repos/${s.repos[repo]}/items`, {
            body: { kind: 'reference', files: guide('new') },
          }),
          201,
          'create',
        );
        await expect(
          await s.call(who, 'PUT', s.itemPath(repo), {
            body: { files: guide('changed') },
            headers: { 'if-match': `"${s.items[repo]}@${repo === 'own' ? 2 : 1}"` },
          }),
          200,
          'save',
        );
        await expect(
          await s.call(who, 'POST', `${s.itemPath('open')}/fork`, { body: { repository_id: s.repos[repo] } }),
          201,
          'fork',
        );
        await expect(await s.call(who, 'DELETE', s.itemPath(repo)), 204, 'delete');
      }
    }
  });

  test('create returns 201 with Location, ETag, the new address and warnings', async () => {
    const s = setup();
    const res = await s.call('write', 'POST', `/v1/repos/${s.repos.own}/items`, {
      body: {
        kind: 'skill',
        aliases: ['tool'],
        message: 'first',
        files: [
          { path: 'SKILL.md', body: '---\nname: Tool\ndescription: d\nversion: 0.1.0\n---\n' },
          { path: 'bin/tool', body: '#!/bin/sh\n', script_lang: 'sh' },
          { path: 'notes.txt', body: 'n', script_lang: null },
        ],
      },
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    const itemId = body.item_id as string;
    assert.equal(res.headers.get('location'), `/v1/repos/${s.repos.own}/items/${itemId}`);
    assert.equal(res.headers.get('etag'), `"${itemId}@1"`);
    assert.equal(body.address, `${s.repos.own}/${itemId}@1`);
    assert.deepEqual(body.version_tag, { name: '0.1.0', previous_rev: null });
    assert.deepEqual(body.warnings, []);
    assert.deepEqual(
      (body.files as { path: string; script_lang: string | null }[]).map((f) => [f.path, f.script_lang]),
      [
        ['bin/tool', 'sh'],
        ['notes.txt', null],
        ['SKILL.md', null],
      ],
    );
    const read = await s.call('write', 'GET', res.headers.get('location') as string);
    assert.deepEqual(((await read.json()) as { aliases: string[] }).aliases, ['tool']); // the skill name "Tool" is the same alias, case-insensitively
  });

  test('bad request bodies are 400 problem+json with a stable code', async () => {
    const s = setup();
    const post = (body: unknown) => s.call('write', 'POST', `/v1/repos/${s.repos.own}/items`, { body });
    const cases: [unknown, string][] = [
      ['not json', 'invalid_json'],
      [[1, 2], 'invalid_json'],
      [{ kind: 'reference' }, 'invalid_request'],
      [{ kind: 'reference', files: [{ path: 'a.md' }] }, 'invalid_request'],
      [{ kind: 'reference', files: guide('x'), aliases: 'one' }, 'invalid_request'],
      [{ kind: 'nope', files: guide('x') }, 'invalid_kind'],
      [{ kind: 'reference', files: [{ path: '../a.md', body: 'x' }] }, 'invalid_path'],
      [{ kind: 'reference', files: [{ path: 'a.txt', body: 'x' }] }, 'invalid_document'],
      [{ kind: 'skill', files: [{ path: 'README.md', body: 'x' }] }, 'skill_md_required'],
    ];
    for (const [body, code] of cases) {
      const res = await post(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.headers.get('content-type'), 'application/problem+json');
      assert.equal(((await res.json()) as { code: string }).code, code, JSON.stringify(body));
    }
  });

  test('saving needs If-Match: 428 without, 412 when stale, 200 with the new ETag', async () => {
    const s = setup();
    const put = (headers: Record<string, string>, path = s.itemPath('own')) =>
      s.call('write', 'PUT', path, { body: { files: guide('v3', 'version: 2.0.0'), message: 'three' }, headers });
    const none = await put({});
    assert.equal(none.status, 428);
    assert.equal(((await none.json()) as { code: string }).code, 'precondition_required');
    const stale = await put({ 'if-match': `"${s.items.own}@1"` });
    assert.equal(stale.status, 412);
    assert.equal(((await stale.json()) as { code: string }).code, 'precondition_failed');
    assert.equal((await put({ 'if-match': '*' })).status, 412);
    const ok = await put({ 'if-match': `"${s.items.own}@2"` });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('etag'), `"${s.items.own}@3"`);
    const body = (await ok.json()) as Record<string, unknown>;
    assert.deepEqual(body.version_tag, { name: '2.0.0', previous_rev: 2 });
    const withRef = await put({ 'if-match': `"${s.items.own}@3"` }, s.itemPath('own', '@3'));
    assert.equal(withRef.status, 400);
    assert.equal(((await withRef.json()) as { code: string }).code, 'invalid_address');
  });

  test('fork copies the referenced revision, by default into the project’s default repository', async () => {
    const s = setup();
    const res = await s.call('write', 'POST', s.itemPath('own', '@1/fork'));
    assert.equal(res.status, 201);
    const body = (await res.json()) as { item_id: string; repository_id: string };
    assert.equal(body.repository_id, s.repos.own);
    const read = await s.call('write', 'GET', res.headers.get('location') as string);
    const view = (await read.json()) as Record<string, unknown>;
    assert.deepEqual(view.forked_from, { repository_id: s.repos.own, item_id: s.items.own, rev: 1 });
    assert.equal(view.version, '1.0.0');
    // A source the principal cannot read is the uniform 404, even into its own repository.
    const hidden = await s.call('write', 'POST', `${s.itemPath('hidden')}/fork`, { body: {} });
    assert.deepEqual(await snapshot(hidden), await uniform404(s));
    // Anonymous has no default repository to fork into.
    const anon = await s.call('anonymous', 'POST', `${s.itemPath('open')}/fork`);
    assert.deepEqual(await snapshot(anon), await uniform404(s));
  });

  test('delete is soft: the item leaves reads and listings; deleting again is 404', async () => {
    const s = setup();
    const res = await s.call('write', 'DELETE', s.itemPath('own'));
    assert.equal(res.status, 204);
    assert.equal(await res.text(), '');
    assert.equal((await s.call('write', 'GET', s.itemPath('own'))).status, 404);
    const listed = await s.call('write', 'GET', `/v1/projects/${s.project.id}/items`);
    const ids = ((await listed.json()) as { items: { item_id: string }[] }).items.map((item) => item.item_id);
    assert.ok(!ids.includes(s.items.own));
    assert.equal((await s.call('write', 'DELETE', s.itemPath('own'))).status, 404);
    assert.ok(s.store.getItem(s.items.own)?.deletedAt);
  });

  test('writes are audited without bodies', async () => {
    const s = setup();
    await s.call('write', 'PUT', s.itemPath('own'), {
      body: { files: guide('SECRET-BODY') },
      headers: { 'if-match': `"${s.items.own}@2"` },
    });
    const entries = s.store.listAudit();
    const save = entries.find((entry) => entry.action === 'item.save' && entry.tokenId === s.writeToken.token.id);
    assert.ok(save);
    assert.ok(!JSON.stringify(entries).includes('SECRET-BODY'));
  });
});

describe('REST request limits', () => {
  test('a body over the request limit is 413 problem+json before it is parsed', async () => {
    const s = setup({ maxRequestBytes: 1024 });
    const big = { kind: 'reference', files: guide('x'.repeat(2000)) };
    for (const [method, path, headers] of [
      ['POST', `/v1/repos/${s.repos.own}/items`, {}],
      ['PUT', s.itemPath('own'), { 'if-match': `"${s.items.own}@2"` }],
      ['POST', `${s.itemPath('open')}/fork`, {}],
    ] as const) {
      const res = await s.call('write', method, path, { body: big, headers });
      assert.equal(res.status, 413, `${method} ${path}`);
      assert.equal(res.headers.get('content-type'), 'application/problem+json');
      assert.equal(((await res.json()) as { code: string }).code, 'limit_exceeded');
    }
    const small = await s.call('write', 'POST', `/v1/repos/${s.repos.own}/items`, {
      body: { kind: 'reference', files: guide('small') },
    });
    assert.equal(small.status, 201);
  });

  test('GET /health needs no token', async () => {
    const s = setup();
    const res = await s.call('anonymous', 'GET', '/health');
    assert.equal(res.status, 200);
  });
});
