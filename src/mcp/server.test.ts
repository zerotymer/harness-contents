import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ClientIpResolver } from '../auth/client-ip.ts';
import { Logger } from '../auth/log.ts';
import { AUTH_FAILURE_RE, authFixture } from '../auth/test-fixture.ts';
import { ADDRESS_PATTERN } from '../domain/address.ts';
import { createApp } from '../http/app.ts';
import { MCP_CHALLENGE } from '../http/auth.ts';

type Who = 'anonymous' | 'read' | 'write';
const READ_TOOLS = ['get_item', 'get_item_file', 'list_items', 'list_revisions'];
const WRITE_TOOLS = ['fork_item', 'put_item'];

const guide = (body: string, frontmatter = 'tags: [Guide]') => [
  { path: 'guide.md', body: `---\n${frontmatter}\n---\n${body}\n` },
];

interface ToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

function setup(options: { allowedOrigins?: string[]; maxRequestBytes?: number } = {}) {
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
    allowedOrigins: options.allowedOrigins ?? [],
  });
  const tokenOf: Record<Who, string | undefined> = {
    anonymous: undefined,
    read: f.readToken.value,
    write: f.writeToken.value,
  };

  const items = {
    own: f.guarded.createItem(f.principals.admin, {
      repositoryId: f.repos.own,
      kind: 'guidance',
      files: guide('own v1', 'tags: [Guide]\nversion: 1.0.0\nteam: own'),
      aliases: ['own-guide'],
    }),
    shared: f.guarded.createItem(f.principals.admin, {
      repositoryId: f.repos.shared,
      kind: 'reference',
      files: guide('shared'),
    }),
    hidden: f.guarded.createItem(f.principals.admin, {
      repositoryId: f.repos.hidden,
      kind: 'reference',
      files: guide('hidden'),
    }),
    open: f.guarded.createItem(f.principals.admin, {
      repositoryId: f.repos.open,
      kind: 'skill',
      files: [
        { path: 'SKILL.md', body: '---\nname: Runner\ndescription: runs\n---\nsee scripts/run.js\n' },
        { path: 'scripts/run.js', body: 'console.log(1);\n' },
      ],
    }),
  };
  const addr = (name: keyof typeof items) => `${items[name].item.repositoryId}/${items[name].item.id}`;

  /** The real MCP client, talking HTTP to the app in-process. */
  async function connect(who: Who, era: 'modern' | 'legacy' = 'modern') {
    const token = tokenOf[who];
    const transport = new StreamableHTTPClientTransport(new URL('http://hcs.test/mcp'), {
      fetch: async (url, init) => app.fetch(new Request(url, init)),
      ...(token === undefined ? {} : { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
    });
    // Spec §6-2 targets the 2026-07-28 revision; 2025-era clients are served by the SDK's stateless fallback.
    const client = new Client(
      { name: 'hcs-test', version: '0' },
      era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
    );
    await client.connect(transport);
    assert.equal(client.getProtocolEra(), era);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as ToolResult;
    return { client, call };
  }

  const rest = async (who: Who, path: string) => {
    const token = tokenOf[who];
    const res = await app.request(path, token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: res.status === 200 ? await res.text() : null };
  };

  return { ...f, app, lines, items, addr, connect, rest, tokenOf };
}

const errorOf = (result: ToolResult) => {
  assert.equal(result.isError, true);
  return JSON.parse(result.content[0]?.text as string) as { code: string; message: string };
};

describe('MCP tools by permission', () => {
  test('read tools for anonymous and read tokens; write tools only for write tokens (both protocol eras)', async () => {
    const s = setup();
    for (const era of ['modern', 'legacy'] as const) {
      for (const [who, expected] of [
        ['anonymous', READ_TOOLS],
        ['read', READ_TOOLS],
        ['write', [...READ_TOOLS, ...WRITE_TOOLS].sort()],
      ] as [Who, string[]][]) {
        const { client, call } = await s.connect(who, era);
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((tool) => tool.name).sort(), expected, `${era} ${who}`);
        const listed = (await call('list_items', {})).structuredContent as { items: unknown[] };
        assert.equal(listed.items.length, who === 'anonymous' ? 1 : 3, `${era} ${who}`);
        await client.close();
      }
    }
  });

  test('every address input carries the address regex as its JSON Schema pattern', async () => {
    const s = setup();
    const { client } = await s.connect('write');
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const address = (tool.inputSchema.properties as Record<string, { pattern?: string }> | undefined)?.address;
      if (tool.name === 'list_items') assert.equal(address, undefined);
      // zod writes the pattern with `/` escaped; compare what the regexes compile to.
      else assert.equal(new RegExp(address?.pattern ?? '').source, new RegExp(ADDRESS_PATTERN).source, tool.name);
    }
    const bad = (await client.callTool({ name: 'get_item', arguments: { address: 'nope' } })) as ToolResult;
    assert.equal(bad.isError, true);
    await client.close();
  });

  test('invalid, revoked and admin tokens get 401 with the RFC 6750 challenge, and are logged', async () => {
    const s = setup();
    const revoked = s.issue('read');
    s.tokens.revoke(s.principals.admin, revoked.token.id);
    for (const token of ['hcs_wrong', revoked.value, s.tokens.issueAdminToken().value]) {
      const res = await s.app.request('/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), MCP_CHALLENGE);
    }
    assert.equal(s.lines.length, 3);
    for (const line of s.lines)
      assert.deepEqual(AUTH_FAILURE_RE.exec(line)?.slice(1), ['203.0.113.5', 'bearer', '/mcp']);
  });
});

describe('MCP reads match REST', () => {
  test('list_items: the readable items, each with a complete address, same as the REST project listing', async () => {
    const s = setup();
    const { call, client } = await s.connect('read');
    const result = await call('list_items', {});
    const items = (result.structuredContent as { items: { address: string; item_id: string }[] }).items;
    assert.deepEqual(
      new Set(items.map((item) => item.address)),
      new Set([s.addr('own'), s.addr('shared'), s.addr('open')]),
    );
    for (const item of items) assert.match(item.address, new RegExp(ADDRESS_PATTERN));
    assert.deepEqual(JSON.parse(result.content[0]?.text as string), result.structuredContent);
    const viaRest = await s.rest('read', `/v1/projects/${s.project.id}/items`);
    assert.deepEqual(result.structuredContent, JSON.parse(viaRest.body as string));

    const filtered = async (args: Record<string, unknown>) =>
      ((await call('list_items', args)).structuredContent as { items: { address: string }[] }).items.map(
        (i) => i.address,
      );
    assert.deepEqual(await filtered({ kind: 'skill' }), [s.addr('open')]);
    assert.deepEqual(await filtered({ aliases: ['runner'] }), [s.addr('open')]);
    assert.deepEqual(await filtered({ attributes: { team: 'own' } }), [s.addr('own')]);
    assert.deepEqual(await filtered({ attributes: { version: '1.0.0' } }), [s.addr('own')]);
    assert.deepEqual(new Set(await filtered({ tags: ['guide'] })), new Set([s.addr('own'), s.addr('shared')]));
    assert.deepEqual(await filtered({ repository_ids: [s.repos.shared, s.repos.hidden] }), [s.addr('shared')]);
    await client.close();

    const anonymous = await s.connect('anonymous');
    const anon = (await anonymous.call('list_items', {})).structuredContent as { items: { address: string }[] };
    assert.deepEqual(
      anon.items.map((item) => item.address),
      [s.addr('open')],
    );
    await anonymous.client.close();
  });

  test('get_item, get_item_file and list_revisions return what REST returns', async () => {
    const s = setup();
    s.guarded.saveItem(s.principals.admin, {
      repositoryId: s.repos.own,
      itemId: s.items.own.item.id,
      ifMatch: s.items.own.etag,
      files: guide('own v2', 'version: 2.0.0'),
    });
    const { call, client } = await s.connect('read');
    const own = s.addr('own');
    const restItem = (path: string) => `/v1/repos/${s.repos.own}/items/${s.items.own.item.id}${path}`;

    for (const ref of ['', '@1', '@1.0.0', '@latest']) {
      const item = (await call('get_item', { address: `${own}${ref}` })).structuredContent as Record<string, unknown>;
      const { etag, ...rest } = item;
      assert.deepEqual(rest, JSON.parse((await s.rest('read', restItem(ref))).body as string), ref);
      assert.equal(etag, `"${s.items.own.item.id}@${ref === '@1' || ref === '@1.0.0' ? 1 : 2}"`);
    }

    const file = await call('get_item_file', { address: `${own}@1`, path: 'GUIDE.md' });
    assert.equal(file.content[0]?.text, (await s.rest('read', restItem('@1/files/guide.md'))).body);
    assert.equal(file.structuredContent?.address, `${own}@1`);
    assert.match(file.structuredContent?.sha256 as string, /^[0-9a-f]{64}$/);
    const script = await call('get_item_file', { address: s.addr('open'), path: 'scripts/run.js' });
    assert.equal(script.content[0]?.text, 'console.log(1);\n');
    assert.equal(script.structuredContent?.script_lang, 'js');

    const revisions = (await call('list_revisions', { address: own })).structuredContent as Record<string, unknown>;
    const { etag, ...history } = revisions;
    assert.deepEqual(history, JSON.parse((await s.rest('read', restItem('/revisions'))).body as string));
    assert.equal(etag, `"${s.items.own.item.id}@2"`);
    assert.equal(errorOf(await call('list_revisions', { address: `${own}@1` })).code, 'invalid_address');
    await client.close();
  });

  test('not permitted and not found are the same tool error', async () => {
    const s = setup();
    const { call, client } = await s.connect('read');
    const missing = await call('get_item', { address: `${randomUUID()}/${randomUUID()}` });
    assert.deepEqual(errorOf(missing), { code: 'not_found', message: 'not found' });
    for (const result of [
      await call('get_item', { address: s.addr('hidden') }),
      await call('get_item_file', { address: s.addr('hidden'), path: 'guide.md' }),
      await call('get_item_file', { address: s.addr('own'), path: 'nope.md' }),
      await call('list_revisions', { address: s.addr('hidden') }),
      await call('get_item', { address: `${s.addr('own')}@9` }),
    ]) {
      assert.deepEqual(result, missing);
    }
    await client.close();
  });
});

describe('MCP writes', () => {
  test('put_item creates and saves with If-Match semantics; the result is what REST then reads', async () => {
    const s = setup();
    const { call, client } = await s.connect('write');
    const created = await call('put_item', {
      repository_id: s.repos.own,
      kind: 'reference',
      aliases: ['notes'],
      files: guide('first', 'version: 0.1.0'),
      message: 'created over MCP',
    });
    assert.equal(created.isError, undefined);
    const out = created.structuredContent as { address: string; item_id: string; etag: string; version_tag: unknown };
    assert.equal(out.address, `${s.repos.own}/${out.item_id}@1`);
    assert.deepEqual(out.version_tag, { name: '0.1.0', previous_rev: null });
    const address = `${s.repos.own}/${out.item_id}`;

    assert.equal(errorOf(await call('put_item', { address, files: guide('x') })).code, 'precondition_required');
    assert.equal(
      errorOf(await call('put_item', { address, if_match: '"stale"', files: guide('x') })).code,
      'precondition_failed',
    );
    assert.equal(
      errorOf(await call('put_item', { address: `${address}@1`, if_match: out.etag, files: guide('x') })).code,
      'invalid_address',
    );
    assert.equal(errorOf(await call('put_item', { files: guide('x') })).code, 'invalid_request');
    assert.equal(
      errorOf(
        await call('put_item', { repository_id: s.repos.own, kind: 'reference', files: [{ path: 'a.txt', body: '' }] }),
      ).code,
      'invalid_document',
    );

    const saved = await call('put_item', { address, if_match: out.etag, files: guide('second') });
    assert.equal((saved.structuredContent as { rev: number }).rev, 2);
    const viaRest = await s.rest('write', `/v1/repos/${s.repos.own}/items/${out.item_id}/files/guide.md`);
    assert.match(viaRest.body as string, /second/);
    const audit = s.store.listAudit().filter((entry) => entry.tokenId === s.writeToken.token.id);
    assert.deepEqual(audit.map((entry) => entry.action).sort(), ['item.create', 'item.save']);
    await client.close();
  });

  test('writes outside repositories granted with write are the uniform not_found', async () => {
    const s = setup();
    const { call, client } = await s.connect('write');
    const missing = errorOf(await call('get_item', { address: `${randomUUID()}/${randomUUID()}` }));
    for (const repo of [s.repos.shared, s.repos.hidden, s.repos.open, randomUUID()]) {
      assert.deepEqual(
        errorOf(await call('put_item', { repository_id: repo, kind: 'reference', files: guide('x') })),
        missing,
      );
      assert.deepEqual(errorOf(await call('fork_item', { address: s.addr('open'), repository_id: repo })), missing);
    }
    for (const name of ['shared', 'open'] as const) {
      const etag = s.items[name].etag;
      assert.deepEqual(
        errorOf(await call('put_item', { address: s.addr(name), if_match: etag, files: guide('x') })),
        missing,
      );
    }
    assert.deepEqual(errorOf(await call('fork_item', { address: s.addr('hidden') })), missing);
    await client.close();
  });

  test('fork_item copies the referenced revision, by default into the project’s default repository', async () => {
    const s = setup();
    const { call, client } = await s.connect('write');
    const result = await call('fork_item', { address: `${s.addr('open')}@1`, aliases: ['my-runner'] });
    const out = result.structuredContent as { repository_id: string; item_id: string };
    assert.equal(out.repository_id, s.repos.own);
    const view = JSON.parse((await s.rest('write', `/v1/repos/${s.repos.own}/items/${out.item_id}`)).body as string);
    assert.deepEqual(view.forked_from, { repository_id: s.repos.open, item_id: s.items.open.item.id, rev: 1 });
    assert.deepEqual(view.aliases, ['my-runner', 'Runner']);
    await client.close();
  });
});

describe('MCP transport', () => {
  const post = (s: ReturnType<typeof setup>, body: unknown, headers: Record<string, string> = {}) =>
    s.app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  test('an Origin not in HCS_ALLOWED_ORIGINS is refused with 403; no Origin or an allowed one passes', async () => {
    const s = setup({ allowedOrigins: ['https://ui.example.com'] });
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    for (const origin of ['https://evil.example', 'null', 'https://ui.example.com:8443', 'not a url']) {
      const res = await post(s, ping, { origin });
      assert.equal(res.status, 403, origin);
      assert.equal(res.headers.get('content-type'), 'application/problem+json');
    }
    // Refused before authentication: a bad token from a bad origin is not even logged as an auth failure.
    assert.equal((await post(s, ping, { origin: 'https://evil.example', authorization: 'Bearer hcs_x' })).status, 403);
    assert.deepEqual(s.lines, []);
    for (const headers of [{}, { origin: 'https://ui.example.com' }, { origin: 'https://UI.example.com:443' }]) {
      assert.notEqual((await post(s, ping, headers)).status, 403, JSON.stringify(headers));
    }
  });

  test('2025-era clients are served statelessly with the same permission-dependent tools', async () => {
    const s = setup();
    const legacy = async (who: Who, method: string, params: Record<string, unknown> = {}) => {
      const token = s.tokenOf[who];
      const res = await post(
        s,
        { jsonrpc: '2.0', id: 1, method, params },
        { 'mcp-protocol-version': '2025-11-25', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      );
      assert.equal(res.status, 200);
      const text = await res.text();
      const json = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] as string);
      return JSON.parse(json) as { result: { tools: { name: string }[] } };
    };
    const init = await legacy('write', 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'old', version: '0' },
    });
    assert.ok(init.result);
    const names = async (who: Who) => (await legacy(who, 'tools/list')).result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(await names('read'), READ_TOOLS);
    assert.deepEqual(await names('write'), [...READ_TOOLS, ...WRITE_TOOLS].sort());
  });

  test('a request body over the limit is 413 before anything is parsed', async () => {
    const s = setup({ maxRequestBytes: 1024 });
    const res = await post(
      s,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'put_item', arguments: { files: guide('x'.repeat(4000)) } },
      },
      { authorization: `Bearer ${s.writeToken.value}`, 'mcp-protocol-version': '2025-11-25' },
    );
    assert.equal(res.status, 413);
  });
});
