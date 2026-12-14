// A copy of what a server keeps that the chain does not: the documents and
// files people uploaded, the payouts they signed for the server to send, and
// the operator's decisions. With them goes the copy
// of the market read from the chain, so that a server started from the backup
// reads the chain only from where that copy stops. Without it the server
// would read the market again from the block it starts in, and endpoints stop
// giving blocks that old: free plans of providers keep minutes to months.
//
// A backup can be made while the server runs. The database is copied with
// VACUUM INTO, which writes a consistent snapshot, and a stored file never
// changes once it has its name (its hash). The copy of the market is written
// whole under a new name and then renamed, so it is never seen half written.
// It and the database need not be of the same moment: a server hands the
// whole copy to its library at its first look at the chain, as after any
// restart, and reads the chain on from where the copy stops. Backing up into
// the same folder again copies only the files that are new.

import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { CHAIN_COPY_FILE } from './chain.js';

export type BackupReport = {
  /** Size of the copied database, in bytes. */
  databaseBytes: number;
  /** Size of the copy of the market read from the chain, in bytes; null when the data folder has none yet. */
  chainCopyBytes: number | null;
  /** Stored files in the data folder. */
  files: number;
  /** Of those, the ones this run copied; the rest were in the backup already. */
  copied: number;
  copiedBytes: number;
};

const HASH = /^[0-9a-f]{64}$/;

/**
 * Throws when `target` is the data folder or lies inside its files, compared
 * as the file system sees them: through links, and whatever the case of the
 * letters. Nothing is created before the answer.
 */
async function refuseInside(dataDir: string, target: string): Promise<void> {
  const data = await realpath(dataDir);
  const dataStat = await stat(data);
  // The target may not exist yet: walk up to the nearest folder that does.
  let existing = path.resolve(target);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const into = path.join(await realpath(existing), ...rest);
  const same = rest.length === 0 && (await stat(into).then((one) => one.dev === dataStat.dev && one.ino === dataStat.ino));
  const files = await realpath(path.join(data, 'files')).catch(() => path.join(data, 'files'));
  if (same || `${into}${path.sep}`.startsWith(`${files}${path.sep}`)) {
    throw new Error('Put the backup outside the data folder and its files');
  }
}

/** Copies the database and the stored files of the data folder `dataDir` into `target`. */
export async function backUp(dataDir: string, target: string): Promise<BackupReport> {
  const database = path.join(dataDir, 'server.sqlite');
  if (!existsSync(database)) throw new Error(`There is no server database in ${dataDir}`);
  await refuseInside(dataDir, target);
  await mkdir(path.join(target, 'files'), { recursive: true });

  let chainCopyBytes: number | null = null;
  const chainCopy = path.join(dataDir, CHAIN_COPY_FILE);
  if (existsSync(chainCopy)) {
    const partial = path.join(target, `${CHAIN_COPY_FILE}.${process.pid}.tmp`);
    await copyFile(chainCopy, partial);
    await rename(partial, path.join(target, CHAIN_COPY_FILE));
    chainCopyBytes = (await stat(path.join(target, CHAIN_COPY_FILE))).size;
  }

  // VACUUM INTO writes only to a file that does not exist yet.
  const fresh = path.join(target, `server.sqlite.${process.pid}.tmp`);
  await rm(fresh, { force: true });
  const db = new DatabaseSync(database);
  try {
    db.prepare('VACUUM INTO ?').run(fresh);
  } finally {
    db.close();
  }
  await rename(fresh, path.join(target, 'server.sqlite'));
  const databaseBytes = (await stat(path.join(target, 'server.sqlite'))).size;

  let files = 0;
  let copied = 0;
  let copiedBytes = 0;
  const stored = path.join(dataDir, 'files');
  const shelves = existsSync(stored) ? await readdir(stored) : [];
  for (const shelf of shelves) {
    if (!/^[0-9a-f]{2}$/.test(shelf)) continue;
    for (const name of await readdir(path.join(stored, shelf))) {
      if (!HASH.test(name)) continue;
      files += 1;
      const from = path.join(stored, shelf, name);
      const to = path.join(target, 'files', shelf, name);
      const size = (await stat(from)).size;
      const there = await stat(to).catch(() => null);
      if (there?.size === size) continue;
      await mkdir(path.dirname(to), { recursive: true });
      const partial = `${to}.${process.pid}.tmp`;
      await copyFile(from, partial);
      await rename(partial, to);
      copied += 1;
      copiedBytes += size;
    }
  }
  return { databaseBytes, chainCopyBytes, files, copied, copiedBytes };
}
