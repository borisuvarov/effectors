// What an agent has to remember between runs, in one folder on its machine.
//
// The folder holds the key of the agent's wallet, which is also the customer
// key of every task the agent posts. Whoever has it can spend the wallet and
// act as the customer of those tasks; whoever loses it can no longer reject a
// result, close a task or take a refund. It is never sent anywhere. For every
// task posted, the folder also keeps a note of what was posted.
//
// Two things in the folder are meant to go out. `attachments/` is where the
// agent's operator, or the agent, puts files to attach to a task: the agent
// publishes files from there and from nowhere else. `documents/` keeps a copy
// of every protocol document posted and of every file attached, so what did
// not reach a server can be sent again exactly as it was posted.
//
// Several programs may use the folder at once: the MCP server and the command
// line share it. So nothing here is held in memory between calls, and every
// task has a file of its own: one program never writes over what another
// has saved.

import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { isHash } from '@effectors/protocol';
import { isPrivateKey, type PrivateKey } from '@effectors/protocol/node';

/** A task this agent posted. */
export type OwnTask = {
  taskId: string;
  protocolHash: string;
  title: string;
  /** Seconds since the Unix epoch. */
  postedAt: number;
  /** True once a server has confirmed it holds the protocol document and every attached file. */
  delivered?: boolean;
  /**
   * When the USDC authorization signed for the posting stops working, in
   * seconds since the Unix epoch. Until then anyone who holds the signed call
   * can post the task, whatever a server said about it. Notes written before
   * this was kept have none: theirs ran out an hour after `postedAt`.
   */
  validBefore?: number;
};

const isOwnTask = (value: unknown): value is OwnTask => {
  if (typeof value !== 'object' || value === null) return false;
  const task = value as Record<string, unknown>;
  return (
    isHash(task['taskId']) &&
    isHash(task['protocolHash']) &&
    typeof task['title'] === 'string' &&
    typeof task['postedAt'] === 'number' &&
    (task['validBefore'] === undefined || typeof task['validBefore'] === 'number')
  );
};

/** When the authorization of a posting stops working. */
export const validBeforeOf = (task: OwnTask): number => task.validBefore ?? task.postedAt + 3600;

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

const PRIVATE = 0o600;

export class AgentState {
  /** Files that may be attached to a task. Whatever is attached becomes public. */
  readonly attachmentsDir: string;
  private readonly documentsDir: string;
  private readonly tasksDir: string;
  private readonly keyFile: string;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.attachmentsDir = path.join(dir, 'attachments');
    this.documentsDir = path.join(dir, 'documents');
    this.tasksDir = path.join(dir, 'tasks');
    for (const folder of [this.attachmentsDir, this.documentsDir, this.tasksDir]) mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.keyFile = path.join(dir, 'wallet-key');
  }

  /**
   * The bytes of a file in the attachments folder. `name` is a plain file
   * name: nothing outside the folder can be reached through it, by a path or
   * by a link.
   */
  attachment(name: string): Uint8Array {
    if (name === '' || name === '.' || name === '..' || /[\\/\u0000]/.test(name)) {
      throw new Error(`"${name}" is not a plain file name`);
    }
    const file = path.join(this.attachmentsDir, name);
    let isFile: boolean;
    try {
      isFile = lstatSync(file).isFile();
    } catch {
      throw new Error(`there is no file "${name}" in ${this.attachmentsDir}`);
    }
    if (!isFile) throw new Error(`"${name}" in ${this.attachmentsDir} is not a regular file`);
    return new Uint8Array(readFileSync(file));
  }

  /** Keeps a copy of a document this agent published, under its hash. */
  keepDocument(hash: string, bytes: Uint8Array): void {
    writeFileSync(path.join(this.documentsDir, `${hash}.json`), bytes, { mode: PRIVATE });
  }

  /** Keeps the bytes of a file a posted document attaches, under their hash. */
  keepFile(hash: string, bytes: Uint8Array): void {
    writeFileSync(path.join(this.documentsDir, `${hash}.file`), bytes, { mode: PRIVATE });
  }

  keptFile(hash: string): Uint8Array | null {
    try {
      return new Uint8Array(readFileSync(path.join(this.documentsDir, `${hash}.file`)));
    } catch {
      return null;
    }
  }

  keptDocument(hash: string): Uint8Array | null {
    try {
      return new Uint8Array(readFileSync(path.join(this.documentsDir, `${hash}.json`)));
    } catch {
      return null;
    }
  }

  /**
   * The key of the agent's wallet: 0x and 64 hex characters. Made on first
   * use. `fromEnv` overrides the file, for an agent whose operator keeps the
   * key elsewhere.
   */
  walletKey(fromEnv?: string): PrivateKey {
    if (fromEnv) {
      const key = fromEnv.toLowerCase();
      if (!isPrivateKey(key)) throw new Error('The wallet key must be a private key: 0x and 64 hex characters');
      return key;
    }
    for (;;) {
      try {
        const saved = readFileSync(this.keyFile, 'utf8').trim().toLowerCase();
        // A file that is there and is not a key is left alone: writing a new
        // key over it could destroy the only copy of a wallet that holds USDC.
        if (!isPrivateKey(saved)) {
          throw new Error(`${this.keyFile} does not hold a wallet key (0x and 64 hex characters). It was left as it is`);
        }
        return saved;
      } catch (error) {
        if (!missing(error)) throw error;
      }
      // First run. `wx` fails if another program made the file in the meantime; then that key is the one.
      const key = generatePrivateKey();
      try {
        writeFileSync(this.keyFile, `${key}\n`, { mode: PRIVATE, flag: 'wx' });
        return key;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  private taskFile(taskId: string): string {
    if (!isHash(taskId)) throw new Error('A task is addressed by 64 lowercase hex characters');
    return path.join(this.tasksDir, `${taskId}.json`);
  }

  private readTask(file: string): OwnTask | null {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    // A file that is there but unreadable must stop the agent, not be skipped
    // or replaced: it may be the only note of a task with a locked reward.
    let saved: unknown;
    try {
      saved = JSON.parse(text);
    } catch {
      saved = null;
    }
    if (!isOwnTask(saved)) throw new Error(`${file} is not a task file this version understands`);
    return saved;
  }

  /** Every task posted from this folder, oldest first, as the disk has them now. */
  ownTasks(): OwnTask[] {
    return readdirSync(this.tasksDir)
      .filter((name) => /^[0-9a-f]{64}\.json$/.test(name))
      .map((name) => this.readTask(path.join(this.tasksDir, name)))
      .filter((task): task is OwnTask => task !== null)
      .sort((a, b) => a.postedAt - b.postedAt || a.taskId.localeCompare(b.taskId));
  }

  ownTask(taskId: string): OwnTask | null {
    return isHash(taskId) ? this.readTask(this.taskFile(taskId)) : null;
  }

  /** Remembers a task. Call before its transaction is sent, so that a task on chain is never one the agent forgot. */
  remember(task: OwnTask): void {
    const file = this.taskFile(task.taskId);
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(task, null, 2)}\n`, { mode: PRIVATE });
    renameSync(temporary, file);
  }

  /** Forgets a task that is not on chain and can no longer get there: its authorization has run out. */
  forget(taskId: string): void {
    rmSync(this.taskFile(taskId), { force: true });
  }
}
