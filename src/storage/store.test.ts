import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { MEMORY, openDatabase, schemaVersion } from './db.ts';
import { ValidationError } from './errors.ts';
import { DEFAULT_LIMITS } from './limits.ts';
import { MIGRATIONS } from './schema.ts';
import { Store, sha256Hex } from './store.ts';

const code = (c: string) => (e: unknown) => e instanceof ValidationError && e.code === c;

function newStore(limits = DEFAULT_LIMITS): Store {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 24, 0, 0, tick++)).toISOString();
  return new Store(openDatabase(MEMORY), { limits: { ...limits }, now });
}

describe('database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hcs-test-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('file databases use WAL, foreign keys and the latest schema; reopening is idempotent', () => {
    const path = join(dir, 'nested', 'hcs.db');
    const db = openDatabase(path);
    assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
    assert.equal(schemaVersion(db), MIGRATIONS.length);
    db.close();
    const again = openDatabase(path);
    assert.equal(schemaVersion(again), MIGRATIONS.length);
    again.close();
  });

  test('refuses a database from a newer server', () => {
    const path = join(dir, 'newer.db');
    const db = openDatabase(path);
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(MIGRATIONS.length + 1, 'x');
    db.close();
    assert.throws(() => openDatabase(path), /newer than this server/);
  });
});

describe('repositories, projects and grants', () => {
  test('create and read with aliases (case-insensitive, overlapping across targets)', () => {
    const store = newStore();
    const a = store.createRepository({
      visibility: 'public',
      description: 'shared',
      aliases: ['Team Skills', 'team skills', '공용'],
    });
    const b = store.createRepository({ aliases: ['TEAM SKILLS'] });
    assert.deepEqual(a.aliases, ['Team Skills', '공용']);
    assert.equal(a.visibility, 'public');
    assert.equal(b.visibility, 'private');
    assert.deepEqual(store.getRepository(a.id.toUpperCase())?.aliases, ['Team Skills', '공용']);
    assert.deepEqual(store.findByAlias('repository', 'team SKILLS'), [a.id, b.id].sort());
    store.setRepositoryDeleted(a.id, true);
    assert.ok(store.getRepository(a.id)?.deletedAt);
    store.setRepositoryDeleted(a.id, false);
    assert.equal(store.getRepository(a.id)?.deletedAt, null);
  });

  test('alias count and characters are checked', () => {
    const store = newStore({ ...DEFAULT_LIMITS, maxAliasesPerTarget: 2 });
    assert.throws(() => store.createRepository({ aliases: ['a', 'b', 'c'] }), code('limit_exceeded'));
    assert.throws(() => store.createRepository({ aliases: ['bad/alias'] }), code('invalid_alias'));
  });

  test('projects, grants (upsert) and missing references', () => {
    const store = newStore();
    const repo = store.createRepository();
    const shared = store.createRepository();
    const project = store.createProject({ defaultRepositoryId: repo.id, aliases: ['Harness'] });
    assert.equal(store.getProject(project.id)?.defaultRepositoryId, repo.id);
    store.setGrant(project.id, repo.id, 'write');
    store.setGrant(project.id, shared.id, 'read');
    store.setGrant(project.id, shared.id, 'write');
    assert.deepEqual(
      store.listGrants(project.id).map((g) => [g.repositoryId, g.access]),
      [
        [repo.id, 'write'],
        [shared.id, 'write'],
      ],
    );
    store.removeGrant(project.id, shared.id);
    assert.equal(store.listGrants(project.id).length, 1);
    assert.throws(() => store.createProject({ defaultRepositoryId: crypto.randomUUID() }), code('not_found'));
  });
});

describe('items, revisions and blobs', () => {
  test('revisions number from 1, store files, attributes and tags', () => {
    const store = newStore();
    const repo = store.createRepository();
    const item = store.createItem({ repositoryId: repo.id, kind: 'skill', aliases: ['code-review'] });
    assert.equal(store.latestRev(item.id), undefined);
    const r1 = store.addRevision(item.id, {
      files: [
        { path: 'SKILL.md', body: '# v1' },
        { path: 'scripts/run.js', body: 'console.log(1)', scriptLang: 'JS' },
      ],
      attributes: { owner: 'team-a' },
      tags: ['Review', 'review', 'lint'],
      message: 'first',
    });
    assert.equal(r1.revision.rev, 1);
    assert.deepEqual(r1.revision.tags, ['Review', 'lint']);
    assert.deepEqual(r1.revision.attributes, { owner: 'team-a' });
    assert.deepEqual(
      r1.revision.files.map((f) => [f.path, f.scriptLang, f.sha256]),
      [
        ['scripts/run.js', 'js', sha256Hex('console.log(1)')],
        ['SKILL.md', null, sha256Hex('# v1')],
      ],
    );
    const r2 = store.addRevision(item.id, { files: [{ path: 'SKILL.md', body: '# v2' }] });
    assert.equal(r2.revision.rev, 2);
    assert.equal(store.getRevision(item.id)?.rev, 2);
    assert.equal(store.getRevision(item.id, 1)?.message, 'first');
    assert.equal(store.getRevisionFile(item.id, 1, 'scripts/RUN.JS')?.body, 'console.log(1)');
    assert.deepEqual(store.findItemsByTag('REVIEW'), [{ itemId: item.id, rev: 1 }]);
    assert.deepEqual(store.findByAlias('item', 'Code-Review'), [item.id]);
  });

  test('identical bodies are stored once (content-addressed)', () => {
    const store = newStore();
    const repo = store.createRepository();
    const a = store.createItem({ repositoryId: repo.id, kind: 'reference' });
    const b = store.createItem({ repositoryId: repo.id, kind: 'guidance' });
    store.addRevision(a.id, { files: [{ path: 'doc.md', body: 'same' }] });
    store.addRevision(a.id, { files: [{ path: 'doc.md', body: 'same' }] });
    store.addRevision(b.id, { files: [{ path: 'other.md', body: 'same' }] });
    const count = store.db.prepare('SELECT COUNT(*) AS n FROM blobs').get() as { n: number };
    assert.equal(count.n, 1);
    assert.equal(store.getBlob(sha256Hex('same')), 'same');
  });

  test('rejects paths that differ only in case, empty revisions, bad text and size violations', () => {
    const store = newStore({ ...DEFAULT_LIMITS, maxFileBytes: 8, warnFileBytes: 4, maxTagsPerItem: 1 });
    const repo = store.createRepository();
    const item = store.createItem({ repositoryId: repo.id, kind: 'skill' });
    assert.throws(
      () =>
        store.addRevision(item.id, {
          files: [
            { path: 'SKILL.md', body: 'a' },
            { path: 'skill.md', body: 'b' },
          ],
        }),
      code('duplicate_path'),
    );
    assert.throws(() => store.addRevision(item.id, { files: [] }), code('empty_revision'));
    assert.throws(() => store.addRevision(item.id, { files: [{ path: '../x', body: 'a' }] }), code('invalid_path'));
    assert.throws(
      () => store.addRevision(item.id, { files: [{ path: 'a', body: '123456789' }] }),
      code('limit_exceeded'),
    );
    assert.throws(() => store.addRevision(item.id, { files: [{ path: 'a', body: '\u{d800}' }] }), code('invalid_text'));
    assert.throws(
      () => store.addRevision(item.id, { files: [{ path: 'a', body: 'a' }], tags: ['x', 'y'] }),
      code('limit_exceeded'),
    );
    const ok = store.addRevision(item.id, { files: [{ path: 'a', body: '12345' }] });
    assert.equal(ok.warnings.length, 1);
    assert.equal(ok.revision.rev, 1);
  });

  test('a failed revision leaves nothing behind', () => {
    const store = newStore();
    const repo = store.createRepository();
    const item = store.createItem({ repositoryId: repo.id, kind: 'reference' });
    assert.throws(() =>
      store.addRevision(item.id, { files: [{ path: 'a.md', body: 'orphan' }], authorTokenId: crypto.randomUUID() }),
    );
    assert.equal(store.latestRev(item.id), undefined);
    assert.equal(store.getBlob(sha256Hex('orphan')), undefined);
  });

  test('items: fork origin, unknown repository, soft delete', () => {
    const store = newStore();
    const repo = store.createRepository();
    const source = store.createItem({ repositoryId: repo.id, kind: 'skill' });
    store.addRevision(source.id, { files: [{ path: 'SKILL.md', body: 'x' }] });
    const fork = store.createItem({
      repositoryId: repo.id,
      kind: 'skill',
      forkedFrom: { repositoryId: repo.id, itemId: source.id, rev: 1 },
    });
    assert.deepEqual(store.getItem(fork.id)?.forkedFrom, { repositoryId: repo.id, itemId: source.id, rev: 1 });
    assert.throws(() => store.createItem({ repositoryId: crypto.randomUUID(), kind: 'skill' }), code('not_found'));
    store.setItemDeleted(source.id, true);
    assert.ok(store.getItem(source.id)?.deletedAt);
  });
});

describe('version tags', () => {
  test('tags are created or moved; lookups are case-insensitive', () => {
    const store = newStore();
    const repo = store.createRepository();
    const item = store.createItem({ repositoryId: repo.id, kind: 'skill' });
    store.addRevision(item.id, { files: [{ path: 'SKILL.md', body: '1' }] });
    store.addRevision(item.id, { files: [{ path: 'SKILL.md', body: '2' }] });
    const created = store.setVersionTag(item.id, 'V1.0', 1);
    assert.equal(store.setVersionTag(item.id, 'V1.0', 1).rev, 1);
    const moved = store.setVersionTag(item.id, 'v1.0', 2);
    assert.deepEqual([moved.name, moved.rev, moved.createdAt], ['v1.0', 2, created.createdAt]);
    store.setVersionTag(item.id, 'V1.0', 1);
    assert.equal(store.getVersionTag(item.id, 'v1.0')?.rev, 1);
    assert.throws(() => store.setVersionTag(item.id, 'latest', 2), code('reserved_version_tag'));
    assert.throws(() => store.setVersionTag(item.id, 'v9', 9), code('not_found'));
    store.setVersionTag(item.id, 'v2', 2);
    assert.deepEqual(
      store.listVersionTags(item.id).map((t) => [t.name, t.rev]),
      [
        ['V1.0', 1],
        ['v2', 2],
      ],
    );
  });
});

describe('tokens and audit', () => {
  test('project and admin tokens are stored by hash; revocation', () => {
    const store = newStore();
    const repo = store.createRepository();
    const project = store.createProject({ defaultRepositoryId: repo.id });
    const t = store.createToken({ scope: 'project', hash: 'h1', projectId: project.id, access: 'read', label: 'ci' });
    assert.equal(t.source, 'issued');
    assert.equal(t.expiresAt, null);
    assert.equal(store.getTokenByHash('h1')?.id, t.id);
    const admin = store.createToken({ scope: 'admin', hash: 'h2', expiresAt: '2026-11-24T12:00:00.000Z' });
    assert.equal(admin.source, 'admin_login');
    assert.equal(admin.projectId, null);
    assert.throws(() => store.createToken({ scope: 'project', hash: 'h1', projectId: project.id, access: 'write' }));
    store.touchToken(t.id);
    assert.ok(store.getToken(t.id)?.lastUsedAt);
    store.revokeAllAdminTokens();
    assert.ok(store.getToken(admin.id)?.revokedAt);
    assert.equal(store.getToken(t.id)?.revokedAt, null);
    store.revokeToken(t.id);
    assert.ok(store.getToken(t.id)?.revokedAt);
    assert.equal(store.listTokens(project.id).length, 1);
  });

  test('audit entries are appended and listed newest first', () => {
    const store = newStore();
    store.appendAudit({ tokenId: null, action: 'item.create', targetKind: 'item', targetId: 'x' });
    store.appendAudit({ tokenId: null, action: 'item.update', targetKind: 'item', targetId: 'x', detail: { rev: 2 } });
    assert.deepEqual(
      store.listAudit().map((a) => [a.action, a.detail]),
      [
        ['item.update', { rev: 2 }],
        ['item.create', {}],
      ],
    );
  });
});
