// `npm run backup -- <dest> [--force]`: an online backup of HCS_DB_PATH (default data/hcs.db) to <dest>.
import { loadConfig } from './config.ts';
import { backupDatabase } from './ops/backup.ts';

const args = process.argv.slice(2);
const force = args.includes('--force');
const [dest, ...extra] = args.filter((a) => a !== '--force');
if (!dest || extra.length > 0 || dest.startsWith('-')) {
  process.stderr.write('usage: npm run backup -- <backup file> [--force]\n');
  process.exit(2);
}
try {
  const { dbPath } = loadConfig();
  const result = await backupDatabase(dbPath, dest, { overwrite: force });
  process.stdout.write(
    `backed up ${dbPath} to ${dest}: ${result.pages} pages, schema ${result.schemaVersion}, ${result.items} items, integrity ok\n`,
  );
} catch (error) {
  process.stderr.write(`hcs backup: ${(error as Error).message}\n`);
  process.exit(1);
}
