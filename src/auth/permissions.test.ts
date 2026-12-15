import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { formatAddress } from '../domain/address.ts';
import { authFixture, doc, isCode } from './test-fixture.ts';

describe('permission matrix (spec §5)', () => {
  // [principal, repository] → expected access. Fixed here so a change to the rules shows up as a test diff.
  const MATRIX = {
    anonymous: { own: 'none', shared: 'none', hidden: 'none', open: 'read' },
    read: { own: 'read', shared: 'read', hidden: 'none', open: 'read' },
    write: { own: 'write', shared: 'read', hidden: 'none', open: 'read' },
    admin: { own: 'write', shared: 'write', hidden: 'write', open: 'write' },
  } as const;

  test('repository access of every principal', () => {
    const f = authFixture();
    for (const [who, row] of Object.entries(MATRIX)) {
      for (const [repo, expected] of Object.entries(row)) {
        const principal = f.principals[who as keyof typeof MATRIX];
        const id = f.repos[repo as keyof typeof f.repos];
        assert.equal(f.access.repositoryAccess(principal, id), expected, `${who} on ${repo}`);
        assert.equal(f.access.canRead(principal, id), expected !== 'none');
        assert.equal(f.access.canWrite(principal, id), expected === 'write');
      }
    }
  });

  test('readable repositories: granted plus public; everything for the admin', () => {
    const f = authFixture();
    const sorted = (ids: string[]) => [...ids].sort();
    assert.deepEqual(f.access.readableRepositoryIds(f.principals.anonymous), [f.repos.open]);
    assert.deepEqual(
      f.access.readableRepositoryIds(f.principals.read),
      sorted([f.repos.own, f.repos.shared, f.repos.open]),
    );
    assert.deepEqual(sorted(f.access.readableRepositoryIds(f.principals.admin)), sorted(Object.values(f.repos)));
  });

  test('soft-deleted, unknown and malformed repositories are invisible to all but the admin', () => {
    const f = authFixture();
    f.store.setRepositoryDeleted(f.repos.own, true);
    f.store.setRepositoryDeleted(f.repos.open, true);
    assert.equal(f.access.repositoryAccess(f.principals.write, f.repos.own), 'none');
    assert.equal(f.access.repositoryAccess(f.principals.anonymous, f.repos.open), 'none');
    assert.equal(f.access.repositoryAccess(f.principals.admin, f.repos.own), 'write');
    assert.deepEqual(f.access.readableRepositoryIds(f.principals.write), [f.repos.shared]);
    for (const principal of Object.values(f.principals)) {
      assert.equal(f.access.repositoryAccess(principal, '00000000-0000-4000-8000-000000000000'), 'none');
      assert.equal(f.access.repositoryAccess(principal, 'not-a-uuid'), 'none');
    }
  });

  test('a write token is limited by the grant; a write grant is limited by a read token', () => {
    const f = authFixture();
    assert.equal(f.access.canWrite(f.principals.write, f.repos.shared), false);
    assert.equal(f.access.canWrite(f.principals.read, f.repos.own), false);
  });
});

describe('guarded content', () => {
  test('denied and missing look the same: not_found', () => {
    const f = authFixture();
    const hidden = f.guarded.createItem(f.principals.admin, {
      repositoryId: f.repos.hidden,
      kind: 'guidance',
      files: doc(),
    });
    const missing = formatAddress(f.repos.own, '00000000-0000-4000-8000-000000000000');
    for (const principal of [f.principals.anonymous, f.principals.read, f.principals.write]) {
      assert.throws(() => f.guarded.getItem(principal, hidden.address), isCode('not_found'));
      assert.throws(() => f.guarded.getFile(principal, hidden.address, 'guide.md'), isCode('not_found'));
      assert.throws(
        () => f.guarded.listRevisions(principal, { repositoryId: f.repos.hidden, itemId: hidden.item.id }),
        isCode('not_found'),
      );
    }
    assert.throws(() => f.guarded.getItem(f.principals.write, missing), isCode('not_found'));
    assert.equal(f.guarded.getItem(f.principals.admin, hidden.address).item.id, hidden.item.id);
  });

  test('writes need write access to the repository', () => {
    const f = authFixture();
    const create = (who: keyof typeof f.principals, repo: keyof typeof f.repos) =>
      f.guarded.createItem(f.principals[who], { repositoryId: f.repos[repo], kind: 'guidance', files: doc() });
    assert.throws(() => create('anonymous', 'open'), isCode('not_found'));
    assert.throws(() => create('read', 'own'), isCode('not_found'));
    assert.throws(() => create('write', 'shared'), isCode('not_found'));
    assert.throws(() => create('write', 'open'), isCode('not_found'));
    const saved = create('write', 'own');
    assert.equal(saved.revision.authorTokenId, (f.principals.write as { tokenId: string }).tokenId);

    const key = { repositoryId: f.repos.own, itemId: saved.item.id };
    assert.throws(
      () => f.guarded.saveItem(f.principals.read, { ...key, ifMatch: saved.etag, files: doc('x') }),
      isCode('not_found'),
    );
    assert.throws(() => f.guarded.deleteItem(f.principals.read, key), isCode('not_found'));
    f.guarded.saveItem(f.principals.write, { ...key, ifMatch: saved.etag, files: doc('x') });
    f.guarded.deleteItem(f.principals.write, key);
  });

  test('restore and deleted reads are for the admin only', () => {
    const f = authFixture();
    const saved = f.guarded.createItem(f.principals.write, {
      repositoryId: f.repos.own,
      kind: 'guidance',
      files: doc(),
    });
    const key = { repositoryId: f.repos.own, itemId: saved.item.id };
    f.guarded.deleteItem(f.principals.write, key);
    assert.throws(
      () => f.guarded.getItem(f.principals.write, saved.address, { includeDeleted: true }),
      isCode('not_found'),
    );
    assert.throws(() => f.guarded.restoreItem(f.principals.write, key), isCode('not_found'));
    assert.equal(
      f.guarded.getItem(f.principals.admin, saved.address, { includeDeleted: true }).item.deletedAt !== null,
      true,
    );
    f.guarded.restoreItem(f.principals.admin, key);
    assert.equal(f.guarded.getItem(f.principals.write, saved.address).item.id, saved.item.id);
  });

  test('fork needs read on the source and write on the target', () => {
    const f = authFixture();
    const open = f.guarded.createItem(f.principals.admin, {
      repositoryId: f.repos.open,
      kind: 'guidance',
      files: doc(),
    });
    const hidden = f.guarded.createItem(f.principals.admin, {
      repositoryId: f.repos.hidden,
      kind: 'guidance',
      files: doc(),
    });
    const forked = f.guarded.fork(f.principals.write, { source: open.address, repositoryId: f.repos.own });
    assert.equal(forked.item.forkedFrom?.itemId, open.item.id);
    assert.throws(
      () => f.guarded.fork(f.principals.write, { source: hidden.address, repositoryId: f.repos.own }),
      isCode('not_found'),
    );
    assert.throws(
      () => f.guarded.fork(f.principals.read, { source: open.address, repositoryId: f.repos.own }),
      isCode('not_found'),
    );
  });

  test('search covers only readable repositories', () => {
    const f = authFixture();
    for (const repo of Object.values(f.repos)) {
      f.guarded.createItem(f.principals.admin, { repositoryId: repo, kind: 'guidance', files: doc() });
    }
    const repoIds = (who: keyof typeof f.principals, narrow?: string[]) =>
      f.guarded
        .searchItems(f.principals[who], narrow ? { repositoryIds: narrow } : {})
        .map((row) => row.repositoryId)
        .sort();
    assert.deepEqual(repoIds('anonymous'), [f.repos.open]);
    assert.deepEqual(repoIds('read'), [f.repos.own, f.repos.shared, f.repos.open].sort());
    assert.deepEqual(repoIds('read', [f.repos.hidden, f.repos.shared]), [f.repos.shared]);
    assert.equal(repoIds('admin').length, 4);
  });

  test('every write is audited with the token id and without bodies', () => {
    const f = authFixture();
    const body = 'SECRET-BODY-TEXT';
    const saved = f.guarded.createItem(f.principals.write, {
      repositoryId: f.repos.own,
      kind: 'guidance',
      files: doc(body),
    });
    const key = { repositoryId: f.repos.own, itemId: saved.item.id };
    const second = f.guarded.saveItem(f.principals.write, { ...key, ifMatch: saved.etag, files: doc(`${body}2`) });
    f.guarded.revertItem(f.principals.write, { ...key, ifMatch: second.etag, to: '1' });
    f.guarded.setItemAliases(f.principals.write, { ...key, aliases: ['a'] });
    f.guarded.fork(f.principals.write, { source: saved.address, repositoryId: f.repos.own });
    f.guarded.deleteItem(f.principals.write, key);
    f.guarded.restoreItem(f.principals.admin, key);

    const entries = f.store.listAudit().filter((entry) => entry.action.startsWith('item.'));
    assert.deepEqual(entries.map((entry) => entry.action).reverse(), [
      'item.create',
      'item.save',
      'item.revert',
      'item.aliases',
      'item.fork',
      'item.delete',
      'item.restore',
    ]);
    const writeTokenId = (f.principals.write as { tokenId: string }).tokenId;
    assert.ok(entries.slice(1).every((entry) => entry.tokenId === writeTokenId));
    assert.ok(!JSON.stringify(f.store.listAudit()).includes(body));
  });

  test('a failed write leaves no audit record', () => {
    const f = authFixture();
    const before = f.store.listAudit().length;
    assert.throws(() =>
      f.guarded.createItem(f.principals.write, { repositoryId: f.repos.own, kind: 'skill', files: doc() }),
    );
    assert.equal(f.store.listAudit().length, before);
  });
});
