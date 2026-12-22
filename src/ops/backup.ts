import { existsSync, realpathSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

export interface BackupResult {
  pages: number;
  schemaVersion: number;
  items: number;
}

/**
 * An online backup of the service database (spec §7: back up the SQLite file) through SQLite's backup API,
 * safe while the server runs: writes made meanwhile restart the copy, so the result is one consistent
 * snapshot. The copy is then checked with `PRAGMA integrity_check`. `dest` must not exist unless `overwrite`.
 */
export async function backupDatabase(
  source: string,
  dest: string,
  options: { overwrite?: boolean } = {},
): Promise<BackupResult> {
  if (!existsSync(source)) throw new Error(`no database at ${source}`);
  if (existsSync(dest)) {
    if (realpathSync(dest) === realpathSync(source)) throw new Error('the backup must not overwrite the database');
    if (!options.overwrite) throw new Error(`${dest} exists (pass --force to overwrite)`);
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${dest}${suffix}`, { force: true });
  } else if (resolve(dest) === resolve(source)) {
    throw new Error('the backup must not overwrite the database');
  }

  const db = new DatabaseSync(source, { readOnly: true });
  let pages: number;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    pages = await backup(db, dest);
  } finally {
    db.close();
  }

  const copy = new DatabaseSync(dest);
  try {
    // A single self-contained file: no -wal next to it.
    copy.exec('PRAGMA journal_mode = DELETE');
    const check = copy.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (check.length !== 1 || check[0]?.integrity_check !== 'ok') {
      throw new Error(`integrity check of ${dest} failed: ${check.map((r) => r.integrity_check).join('; ')}`);
    }
    const version = copy.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number };
    const items = copy.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number };
    return { pages, schemaVersion: Number(version.v), items: Number(items.n) };
  } finally {
    copy.close();
  }
}
