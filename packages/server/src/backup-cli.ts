// Command-line entry: `npm run backup -- <folder>` from the repository root, or
// in Docker `docker compose exec server npm run -s backup -- /data/backup`.
//
// Copies the server's database, stored files and copy of the market into the
// folder; see backup.ts. Safe while the server runs. To restore, stop the
// server, delete server.sqlite-wal and server.sqlite-shm from its data folder
// if they are there (they belong to the old database, and SQLite would apply
// them to the restored one), put server.sqlite, chain-copy.json and files/
// from the backup in, and start it.
//
// Settings: EFFECTORS_DATA_DIR, the server's data folder (.effectors/server by default).

import path from 'node:path';
import { backUp } from './backup.js';

const target = process.argv[2];
if (target === undefined || process.argv.length > 3) {
  console.error(
    'Usage: npm run backup -- <folder>\n\nCopies the database, the stored files and the copy of the market of the server in EFFECTORS_DATA_DIR into the folder.',
  );
  process.exit(1);
}
const dataDir = path.resolve(process.env['EFFECTORS_DATA_DIR'] || path.join('.effectors', 'server'));
const into = path.resolve(target);
try {
  const report = await backUp(dataDir, into);
  const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  console.log(
    [
      `Backed up ${dataDir} into ${into}:`,
      `  database  ${mib(report.databaseBytes)}`,
      `  market    ${report.chainCopyBytes === null ? 'no copy read from the chain yet' : `the copy read from the chain (${mib(report.chainCopyBytes)})`}`,
      `  files     ${report.files}, of them ${report.copied} new (${mib(report.copiedBytes)})`,
    ].join('\n'),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
