import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { ContentService } from '../domain/items.ts';
import { openDatabase } from '../storage/db.ts';
import { Store } from '../storage/store.ts';
import { backupDatabase } from './backup.ts';

const dir = mkdtempSync(join(tmpdir(), 'hcs-backup-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function liveDatabase(name: string) {
  const path = join(dir, name);
  const store = new Store(openDatabase(path));
  const content = new ContentService(store);
  const repo = store.createRepository();
  const save = (body: string) =>
    content.createItem({
      repositoryId: repo.id,
      kind: 'guidance',
      files: [{ path: 'g.md', body }],
      authorTokenId: null,
    });
  return { path, store, save };
}

describe('online backup', () => {
  test('copies a database that is open (WAL, uncheckpointed writes) into one consistent, checked file', async () => {
    const live = liveDatabase('live.db');
    const first = live.save('one');
    live.save('two');
    assert.ok(existsSync(`${live.path}-wal`), 'writes are still in the WAL');

    const dest = join(dir, 'copy.db');
    const result = await backupDatabase(live.path, dest);
    assert.equal(result.items, 2);
    assert.ok(result.schemaVersion >= 2);
    assert.ok(!existsSync(`${dest}-wal`), 'the backup is a single file');

    // The copy opens as a working service database with the same content.
    const restored = new ContentService(new Store(openDatabase(dest)));
    const view = restored.getItem(`${first.item.repositoryId}/${first.item.id}`);
    assert.equal(view.revision.rev, 1);
    live.store.db.close();
  });

  test('refuses to overwrite an existing file unless forced, and never the database itself', async () => {
    const live = liveDatabase('live2.db');
    live.save('x');
    const dest = join(dir, 'copy2.db');
    await backupDatabase(live.path, dest);
    await assert.rejects(backupDatabase(live.path, dest), /exists/);
    await backupDatabase(live.path, dest, { overwrite: true });
    await assert.rejects(backupDatabase(live.path, live.path, { overwrite: true }), /must not overwrite/);
    await assert.rejects(backupDatabase(join(dir, 'missing.db'), join(dir, 'x.db')), /no database/);
    live.store.db.close();
  });
});
