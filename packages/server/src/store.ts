// What the server remembers, in one SQLite file.
//
// Tasks, slots, servers and flags are a copy of the two contracts: the chain
// is the truth and this copy can be rebuilt from it at any time. Documents,
// file records and the operator's decisions exist only here and on other
// servers.

import { randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  DocumentSchema,
  EscrowState,
  FlagRecord,
  ServerRecord,
  SlotRecord,
  TaskRecord,
  Verdict,
} from '@effectors/protocol';

export type TaskRow = TaskRecord & {
  /** When this server first saw the task, in seconds since the Unix epoch. */
  firstSeen: number;
  verdict: Verdict;
  verdictReason: string | null;
  /** Title from the protocol document, once the server has it. */
  title: string | null;
};

export type StoredDocument = { hash: string; schema: DocumentSchema; body: Uint8Array };

/** What changed in the registry contract; with `full`, all of it. */
export type RegistryChanges = {
  full: boolean;
  servers: ServerRecord[];
  serversGone: string[];
  flags: FlagRecord[];
  flagsGone: FlagRecord[];
};

/** The items in a random order. */
export function shuffled<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

/** A file that a stored document lists. */
export type FileListing = { document: string; hash: string; name: string; size: number; mediaType: string };

export type Decision = 'approve' | 'hide';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  customer TEXT NOT NULL,
  protocol_hash TEXT NOT NULL,
  category INTEGER NOT NULL,
  reward TEXT NOT NULL,
  slots INTEGER NOT NULL,
  claimed INTEGER NOT NULL,
  submitted INTEGER NOT NULL,
  payable INTEGER NOT NULL,
  claim_deadline INTEGER NOT NULL,
  submit_deadline INTEGER NOT NULL,
  review_deadline INTEGER NOT NULL,
  closed INTEGER NOT NULL,
  refunded INTEGER NOT NULL,
  min_paid INTEGER NOT NULL,
  first_seen INTEGER NOT NULL,
  verdict TEXT NOT NULL DEFAULT 'pending',
  verdict_reason TEXT,
  title TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS tasks_by_protocol ON tasks (protocol_hash);
CREATE INDEX IF NOT EXISTS tasks_by_customer ON tasks (customer);

CREATE TABLE IF NOT EXISTS slots (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  executor TEXT NOT NULL,
  result_hash TEXT,
  rejection_hash TEXT,
  status TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS slots_by_task ON slots (task_id);
CREATE INDEX IF NOT EXISTS slots_by_executor ON slots (executor);
CREATE INDEX IF NOT EXISTS slots_by_result ON slots (result_hash);
CREATE INDEX IF NOT EXISTS slots_by_rejection ON slots (rejection_hash);

CREATE TABLE IF NOT EXISTS servers (key TEXT PRIMARY KEY, url TEXT NOT NULL) STRICT;

CREATE TABLE IF NOT EXISTS flags (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  server TEXT NOT NULL,
  reason INTEGER NOT NULL,
  note_hash TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS flags_by_task ON flags (task_id);
CREATE INDEX IF NOT EXISTS flags_by_note ON flags (note_hash);

CREATE TABLE IF NOT EXISTS documents (
  hash TEXT PRIMARY KEY,
  schema TEXT NOT NULL,
  body BLOB NOT NULL,
  stored_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS document_files (
  document TEXT NOT NULL,
  hash TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  PRIMARY KEY (document, name)
) STRICT;
CREATE INDEX IF NOT EXISTS document_files_by_hash ON document_files (hash);

CREATE TABLE IF NOT EXISTS files (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, stored_at INTEGER NOT NULL) STRICT;

CREATE TABLE IF NOT EXISTS bad_documents (hash TEXT PRIMARY KEY, problem TEXT NOT NULL, seen_at INTEGER NOT NULL) STRICT;

CREATE TABLE IF NOT EXISTS decisions (
  task_id TEXT PRIMARY KEY,
  decision TEXT NOT NULL,
  decided_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS fetches (hash TEXT PRIMARY KEY, tries INTEGER NOT NULL, next_try INTEGER NOT NULL) STRICT;

-- The results a task had on the chain when it was taken down here, as a JSON
-- list of hashes: a takedown covers these and not what is handed in later.
CREATE TABLE IF NOT EXISTS takedowns (task_id TEXT PRIMARY KEY, results TEXT NOT NULL) STRICT;

-- An executor's signed call to collect the reward of a handed-in result, kept
-- to be sent once review is over: one for each slot, the latest one given.
-- It exists nowhere else, and backups keep it.
CREATE TABLE IF NOT EXISTS payouts (
  slot_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  given_at INTEGER NOT NULL,
  tries INTEGER NOT NULL,
  next_try INTEGER NOT NULL
) STRICT;
`;

type Row = Record<string, unknown>;

const TASK_COLUMNS = `id, customer, protocol_hash, category, reward, slots, claimed, submitted, payable,
  claim_deadline, submit_deadline, review_deadline, closed, refunded, min_paid, first_seen, verdict, verdict_reason, title`;

const taskRow = (row: Row): TaskRow => ({
  id: row['id'] as string,
  customer: row['customer'] as string,
  protocolHash: row['protocol_hash'] as string,
  category: row['category'] as number,
  reward: row['reward'] as string,
  slots: row['slots'] as number,
  claimed: row['claimed'] as number,
  submitted: row['submitted'] as number,
  payable: row['payable'] as number,
  claimDeadline: row['claim_deadline'] as number,
  submitDeadline: row['submit_deadline'] as number,
  reviewDeadline: row['review_deadline'] as number,
  closed: row['closed'] === 1,
  refunded: row['refunded'] === 1,
  minPaid: row['min_paid'] as number,
  firstSeen: row['first_seen'] as number,
  verdict: row['verdict'] as Verdict,
  verdictReason: (row['verdict_reason'] as string | null) ?? null,
  title: (row['title'] as string | null) ?? null,
});

const slotRow = (row: Row): SlotRecord => ({
  id: row['id'] as string,
  taskId: row['task_id'] as string,
  executor: row['executor'] as string,
  resultHash: (row['result_hash'] as string | null) ?? null,
  rejectionHash: (row['rejection_hash'] as string | null) ?? null,
  status: row['status'] as SlotRecord['status'],
});

const flagRow = (row: Row): FlagRecord => ({
  id: row['id'] as string,
  taskId: row['task_id'] as string,
  server: row['server'] as string,
  reason: row['reason'] as number,
  noteHash: (row['note_hash'] as string | null) ?? null,
});

const listingRow = (row: Row): FileListing => ({
  document: row['document'] as string,
  hash: row['hash'] as string,
  name: row['name'] as string,
  size: row['size'] as number,
  mediaType: row['media_type'] as string,
});

export type TaskFilter = {
  verdicts: Verdict[];
  category?: number;
  customer?: string;
  /** Tasks first seen before this one, for paging. */
  before?: { firstSeen: number; id: string };
  /** Only tasks with a free slot that can still be claimed at this time. */
  openAt?: number;
  limit: number;
};

export class Store {
  private readonly db: DatabaseSync;

  /** `path` is a file, or ":memory:" for a store that lives as long as the process. */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private all(sql: string, ...params: (string | number | null | Uint8Array)[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  private get(sql: string, ...params: (string | number | null | Uint8Array)[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private run(sql: string, ...params: (string | number | null | Uint8Array)[]): void {
    this.db.prepare(sql).run(...params);
  }

  private atomically<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // --- copy of the escrow contract

  /**
   * Takes in tasks and slots of the escrow contract, new or changed. Returns
   * the ids of tasks seen for the first time. A task or slot that cannot be
   * stored is reported and left out: anyone can write to the contract, and
   * one odd record must not keep the server from seeing the rest.
   */
  applyEscrow(state: EscrowState, now: number, report: (line: string) => void = () => {}): string[] {
    return this.atomically(() => {
      const isKnown = this.db.prepare('SELECT 1 FROM tasks WHERE id = ?');
      const known = new Set(state.tasks.filter((t) => isKnown.get(t.id) !== undefined).map((t) => t.id));
      const upsertTask = this.db.prepare(`
        INSERT INTO tasks (id, customer, protocol_hash, category, reward, slots, claimed, submitted, payable,
          claim_deadline, submit_deadline, review_deadline, closed, refunded, min_paid, first_seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          claimed = excluded.claimed, submitted = excluded.submitted, payable = excluded.payable,
          closed = excluded.closed, refunded = excluded.refunded`);
      const stored = new Set<string>();
      for (const t of state.tasks) {
        try {
          upsertTask.run(
            t.id, t.customer, t.protocolHash, t.category, t.reward, t.slots, t.claimed, t.submitted, t.payable,
            t.claimDeadline, t.submitDeadline, t.reviewDeadline, t.closed ? 1 : 0, t.refunded ? 1 : 0, t.minPaid, now,
          );
          stored.add(t.id);
        } catch (error) {
          report(`task ${t.id} cannot be stored and is left out: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const upsertSlot = this.db.prepare(`
        INSERT INTO slots (id, task_id, executor, result_hash, rejection_hash, status) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          result_hash = excluded.result_hash, rejection_hash = excluded.rejection_hash, status = excluded.status`);
      for (const s of state.slots) {
        try {
          upsertSlot.run(s.id, s.taskId, s.executor, s.resultHash, s.rejectionHash, s.status);
        } catch (error) {
          report(`slot ${s.id} cannot be stored and is left out: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return [...stored].filter((id) => !known.has(id));
    });
  }

  /**
   * Takes in what changed in the registry contract; with `full`, replaces
   * the copy of it. Anyone can add servers, so each change costs one row, and
   * the rows nothing changed are left alone.
   */
  applyRegistry(changes: RegistryChanges): void {
    this.atomically(() => {
      if (changes.full) this.db.exec('DELETE FROM servers; DELETE FROM flags;');
      const server = this.db.prepare('INSERT INTO servers (key, url) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET url = excluded.url');
      for (const s of changes.servers) server.run(s.key, s.url);
      const serverGone = this.db.prepare('DELETE FROM servers WHERE key = ?');
      for (const key of changes.serversGone) serverGone.run(key);
      const flag = this.db.prepare(`
        INSERT INTO flags (id, task_id, server, reason, note_hash) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET reason = excluded.reason, note_hash = excluded.note_hash`);
      for (const f of changes.flags) flag.run(f.id, f.taskId, f.server, f.reason, f.noteHash);
      const flagGone = this.db.prepare('DELETE FROM flags WHERE id = ?');
      for (const f of changes.flagsGone) flagGone.run(f.id);
    });
  }

  task(id: string): TaskRow | null {
    const row = this.get(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, id);
    return row ? taskRow(row) : null;
  }

  allTasks(): TaskRow[] {
    return this.all(`SELECT ${TASK_COLUMNS} FROM tasks`).map(taskRow);
  }

  /** Newest first. */
  tasks(filter: TaskFilter): TaskRow[] {
    const where = [`verdict IN (${filter.verdicts.map(() => '?').join(', ')})`];
    const params: (string | number)[] = [...filter.verdicts];
    if (filter.category !== undefined) {
      where.push('category = ?');
      params.push(filter.category);
    }
    if (filter.customer !== undefined) {
      where.push('customer = ?');
      params.push(filter.customer);
    }
    if (filter.openAt !== undefined) {
      where.push('closed = 0 AND claimed < slots AND claim_deadline > ?');
      params.push(filter.openAt);
    }
    if (filter.before !== undefined) {
      where.push('(first_seen < ? OR (first_seen = ? AND id < ?))');
      params.push(filter.before.firstSeen, filter.before.firstSeen, filter.before.id);
    }
    params.push(filter.limit);
    return this.all(
      `SELECT ${TASK_COLUMNS} FROM tasks WHERE ${where.join(' AND ')} ORDER BY first_seen DESC, id DESC LIMIT ?`,
      ...params,
    ).map(taskRow);
  }

  /** How many tasks have this verdict. */
  countTasks(verdict: Verdict): number {
    return Number(this.get('SELECT count(*) AS n FROM tasks WHERE verdict = ?', verdict)?.['n'] ?? 0);
  }

  tasksByProtocol(hash: string): TaskRow[] {
    return this.all(`SELECT ${TASK_COLUMNS} FROM tasks WHERE protocol_hash = ?`, hash).map(taskRow);
  }

  setVerdict(taskId: string, verdict: Verdict, reason: string | null, title: string | null): void {
    this.run('UPDATE tasks SET verdict = ?, verdict_reason = ?, title = ? WHERE id = ?', verdict, reason, title, taskId);
  }

  slot(id: string): SlotRecord | null {
    const row = this.get('SELECT * FROM slots WHERE id = ?', id);
    return row ? slotRow(row) : null;
  }

  slotsOf(taskId: string): SlotRecord[] {
    return this.all('SELECT * FROM slots WHERE task_id = ? ORDER BY id', taskId).map(slotRow);
  }

  /** The slots an executor key holds, the slot of the newest task first. */
  slotsOfExecutor(executor: string, limit: number): { slot: SlotRecord; task: TaskRow }[] {
    const slots = this.all(
      `SELECT s.* FROM slots s JOIN tasks t ON t.id = s.task_id
       WHERE s.executor = ? ORDER BY t.first_seen DESC, t.id DESC LIMIT ?`,
      executor,
      limit,
    ).map(slotRow);
    return slots.map((slot) => ({ slot, task: this.task(slot.taskId)! }));
  }

  slotsByExecutor(executor: string): SlotRecord[] {
    return this.all('SELECT * FROM slots WHERE executor = ? ORDER BY id', executor).map(slotRow);
  }

  slotsByResult(hash: string): SlotRecord[] {
    return this.all('SELECT * FROM slots WHERE result_hash = ?', hash).map(slotRow);
  }

  slotsByRejection(hash: string): SlotRecord[] {
    return this.all('SELECT * FROM slots WHERE rejection_hash = ?', hash).map(slotRow);
  }

  /** Every hash a slot points to: result manifests and rejection notes. */
  slotDocumentHashes(): string[] {
    return this.all(
      `SELECT result_hash AS hash FROM slots WHERE result_hash IS NOT NULL
       UNION SELECT rejection_hash FROM slots WHERE rejection_hash IS NOT NULL`,
    ).map((row) => row['hash'] as string);
  }

  // --- copy of the registry contract

  servers(): ServerRecord[] {
    return this.all('SELECT key, url FROM servers ORDER BY key').map((row) => ({
      key: row['key'] as string,
      url: row['url'] as string,
    }));
  }

  serverCount(): number {
    return this.get('SELECT count(*) AS count FROM servers')?.['count'] as number;
  }

  server(key: string): ServerRecord | null {
    const row = this.get('SELECT key, url FROM servers WHERE key = ?', key);
    return row ? { key: row['key'] as string, url: row['url'] as string } : null;
  }

  /**
   * Up to `count` servers picked at random, none of them in `excluded`.
   * Anyone can add as many servers as they pay fees for, so neither the
   * order nor the work may depend on their keys or on how many there are:
   * each pick is one look at a random place in the table.
   */
  randomServers(count: number, excluded: ReadonlySet<string>): ServerRecord[] {
    const range = this.get('SELECT min(rowid) AS low, max(rowid) AS high FROM servers');
    const low = range?.['low'] as number | null;
    const high = range?.['high'] as number | null;
    if (low === null || high === null || count <= 0) return [];
    const picked = new Map<string, ServerRecord>();
    const take = (row: Record<string, unknown>) => {
      const key = row['key'] as string;
      if (!excluded.has(key)) picked.set(key, { key, url: row['url'] as string });
    };
    if (high - low + 1 <= 4 * count) {
      for (const row of this.all('SELECT key, url FROM servers')) take(row);
      return shuffled([...picked.values()]).slice(0, count);
    }
    const at = this.db.prepare('SELECT key, url FROM servers WHERE rowid >= ? ORDER BY rowid LIMIT 1');
    for (let tries = 0; picked.size < count && tries < 4 * count; tries++) {
      const row = at.get(low + randomInt(high - low + 1)) as Record<string, unknown> | undefined;
      if (row) take(row);
    }
    return [...picked.values()];
  }

  flags(): FlagRecord[] {
    return this.all('SELECT * FROM flags ORDER BY id').map(flagRow);
  }

  flagsOf(taskId: string): FlagRecord[] {
    return this.all('SELECT * FROM flags WHERE task_id = ? ORDER BY id', taskId).map(flagRow);
  }

  flagsByNote(hash: string): FlagRecord[] {
    return this.all('SELECT * FROM flags WHERE note_hash = ?', hash).map(flagRow);
  }

  // --- documents and files

  document(hash: string): StoredDocument | null {
    const row = this.get('SELECT hash, schema, body FROM documents WHERE hash = ?', hash);
    if (!row) return null;
    return { hash, schema: row['schema'] as DocumentSchema, body: row['body'] as Uint8Array };
  }

  hasDocument(hash: string): boolean {
    return this.get('SELECT 1 FROM documents WHERE hash = ?', hash) !== undefined;
  }

  /** Stores a checked document together with the files it lists. */
  putDocument(document: StoredDocument, files: Omit<FileListing, 'document'>[], now: number): void {
    this.atomically(() => {
      this.run(
        'INSERT OR IGNORE INTO documents (hash, schema, body, stored_at) VALUES (?, ?, ?, ?)',
        document.hash, document.schema, document.body, now,
      );
      const listing = this.db.prepare(
        'INSERT OR IGNORE INTO document_files (document, hash, name, size, media_type) VALUES (?, ?, ?, ?, ?)',
      );
      for (const file of files) listing.run(document.hash, file.hash, file.name, file.size, file.mediaType);
      this.run('DELETE FROM bad_documents WHERE hash = ?', document.hash);
      this.run('DELETE FROM fetches WHERE hash = ?', document.hash);
    });
  }

  /** The files a stored document lists. */
  filesOf(document: string): FileListing[] {
    return this.all('SELECT * FROM document_files WHERE document = ? ORDER BY name', document).map(listingRow);
  }

  /** Every stored document that lists a file with this hash. */
  listingsOf(fileHash: string): FileListing[] {
    return this.all('SELECT * FROM document_files WHERE hash = ?', fileHash).map(listingRow);
  }

  allListings(): FileListing[] {
    return this.all('SELECT * FROM document_files').map(listingRow);
  }

  hasFile(hash: string): boolean {
    return this.get('SELECT 1 FROM files WHERE hash = ?', hash) !== undefined;
  }

  fileSize(hash: string): number | null {
    const row = this.get('SELECT size FROM files WHERE hash = ?', hash);
    return row ? (row['size'] as number) : null;
  }

  storedFiles(): { hash: string; size: number }[] {
    return this.all('SELECT hash, size FROM files').map((row) => ({ hash: row['hash'] as string, size: row['size'] as number }));
  }

  forgetFile(hash: string): void {
    this.run('DELETE FROM files WHERE hash = ?', hash);
  }

  putFile(hash: string, size: number, now: number): void {
    this.run('INSERT OR IGNORE INTO files (hash, size, stored_at) VALUES (?, ?, ?)', hash, size, now);
    this.run('DELETE FROM fetches WHERE hash = ?', hash);
  }

  /** The bytes behind this hash are not a valid document, and never will be. */
  badDocument(hash: string): string | null {
    const row = this.get('SELECT problem FROM bad_documents WHERE hash = ?', hash);
    return row ? (row['problem'] as string) : null;
  }

  putBadDocument(hash: string, problem: string, now: number): void {
    this.run('INSERT OR REPLACE INTO bad_documents (hash, problem, seen_at) VALUES (?, ?, ?)', hash, problem, now);
    this.run('DELETE FROM fetches WHERE hash = ?', hash);
  }

  // --- operator decisions

  decision(taskId: string): Decision | null {
    const row = this.get('SELECT decision FROM decisions WHERE task_id = ?', taskId);
    return row ? (row['decision'] as Decision) : null;
  }

  /** The tasks the operator took down here. */
  hiddenTasks(): string[] {
    return this.all("SELECT task_id FROM decisions WHERE decision = 'hide'").map((row) => row['task_id'] as string);
  }

  /** For each task taken down here, the results it had on the chain then. */
  takedowns(): Map<string, string[]> {
    return new Map(
      this.all('SELECT task_id, results FROM takedowns').map((row) => [row['task_id'] as string, JSON.parse(row['results'] as string) as string[]]),
    );
  }

  keepTakedown(taskId: string, results: string[]): void {
    this.run('INSERT OR REPLACE INTO takedowns (task_id, results) VALUES (?, ?)', taskId, JSON.stringify(results));
  }

  forgetTakedown(taskId: string): void {
    this.run('DELETE FROM takedowns WHERE task_id = ?', taskId);
  }

  setDecision(taskId: string, decision: Decision | null, now: number): void {
    if (decision === null) this.run('DELETE FROM decisions WHERE task_id = ?', taskId);
    else this.run('INSERT OR REPLACE INTO decisions (task_id, decision, decided_at) VALUES (?, ?, ?)', taskId, decision, now);
  }

  // --- payouts to send

  /** Keeps a signed call to collect the reward of a slot, in place of the one before. */
  putPayout(slotId: string, data: string, now: number): void {
    this.run(
      `INSERT INTO payouts (slot_id, data, given_at, tries, next_try) VALUES (?, ?, ?, 0, 0)
       ON CONFLICT (slot_id) DO UPDATE SET data = excluded.data, given_at = excluded.given_at, tries = 0, next_try = 0`,
      slotId, data, now,
    );
  }

  hasPayout(slotId: string): boolean {
    return this.get('SELECT 1 FROM payouts WHERE slot_id = ?', slotId) !== undefined;
  }

  /**
   * The payouts that can go out now, the longest waiting first: for a result
   * still handed in and not paid, in a task that is closed or whose review
   * ended by `reviewOverBy`, and not put off after a failed try.
   */
  payoutsDue(reviewOverBy: number, now: number, limit: number): { slotId: string; data: string; tries: number }[] {
    return this.all(
      `SELECT p.slot_id, p.data, p.tries FROM payouts p
       JOIN slots s ON s.id = p.slot_id JOIN tasks t ON t.id = s.task_id
       WHERE s.status = 'submitted' AND (t.closed = 1 OR t.review_deadline <= ?) AND p.next_try <= ?
       ORDER BY p.next_try, p.given_at LIMIT ?`,
      reviewOverBy, now, limit,
    ).map((row) => ({ slotId: row['slot_id'] as string, data: row['data'] as string, tries: row['tries'] as number }));
  }

  /** Puts a payout off after a failed try. */
  payoutFailed(slotId: string, nextTry: number): void {
    this.run('UPDATE payouts SET tries = tries + 1, next_try = ? WHERE slot_id = ?', nextTry, slotId);
  }

  /** Forgets the payouts of slots that were paid or rejected: nothing is left for them to do. Returns how many. */
  dropSettledPayouts(): number {
    return Number(
      this.db
        .prepare(`DELETE FROM payouts WHERE slot_id IN (SELECT id FROM slots WHERE status IN ('paid', 'rejected'))`)
        .run().changes,
    );
  }

  countPayouts(): number {
    return this.get('SELECT COUNT(*) AS n FROM payouts')!['n'] as number;
  }

  // --- fetching from other servers

  /** When to ask other servers for a hash again, or null if it was never tried. */
  fetchState(hash: string): { tries: number; nextTry: number } | null {
    const row = this.get('SELECT tries, next_try FROM fetches WHERE hash = ?', hash);
    return row ? { tries: row['tries'] as number, nextTry: row['next_try'] as number } : null;
  }

  recordFetchFailure(hash: string, nextTry: number): void {
    this.run(
      `INSERT INTO fetches (hash, tries, next_try) VALUES (?, 1, ?)
       ON CONFLICT (hash) DO UPDATE SET tries = tries + 1, next_try = excluded.next_try`,
      hash, nextTry,
    );
  }

  // --- small facts

  meta(key: string): string | null {
    const row = this.get('SELECT value FROM meta WHERE key = ?', key);
    return row ? (row['value'] as string) : null;
  }

  setMeta(key: string, value: string): void {
    this.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
  }

  /** How one key has done as an executor and as a customer, from what the contract records. */
  standing(key: string): {
    asExecutor: { claimed: number; submitted: number; rejected: number; paid: number };
    asCustomer: { tasks: number; results: number; rejected: number };
  } {
    const count = (sql: string, ...params: string[]) => (this.get(sql, ...params)?.['n'] as number | undefined) ?? 0;
    return {
      asExecutor: {
        claimed: count('SELECT count(*) AS n FROM slots WHERE executor = ?', key),
        submitted: count("SELECT count(*) AS n FROM slots WHERE executor = ? AND status != 'claimed'", key),
        rejected: count("SELECT count(*) AS n FROM slots WHERE executor = ? AND status = 'rejected'", key),
        paid: count("SELECT count(*) AS n FROM slots WHERE executor = ? AND status = 'paid'", key),
      },
      asCustomer: {
        tasks: count('SELECT count(*) AS n FROM tasks WHERE customer = ?', key),
        results: count(
          "SELECT count(*) AS n FROM slots JOIN tasks ON tasks.id = slots.task_id WHERE tasks.customer = ? AND slots.status != 'claimed'",
          key,
        ),
        rejected: count(
          "SELECT count(*) AS n FROM slots JOIN tasks ON tasks.id = slots.task_id WHERE tasks.customer = ? AND slots.status = 'rejected'",
          key,
        ),
      },
    };
  }
}
