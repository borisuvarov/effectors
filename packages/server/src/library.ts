// The documents and files this server keeps, and the rules for taking them in
// and giving them out.
//
// The server stores nothing on request. It takes a document only if a contract
// already points at its hash, and a file only if a stored document lists it.
// So it cannot be used as a file host, and everything it holds can be traced
// to a task.
//
// What it gives out follows from the same links: a document or file is public
// when the task it belongs to is listed here, and a result only once nobody
// can hand in a copy of it any more.

import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import {
  MAX_DOCUMENT_BYTES,
  PictureError,
  flagReasonByCode,
  parseDocument,
  pictureFormat,
  resultsRevealed,
  sha256Hex,
  withoutMetadata,
  type AnyDocument,
  type FlagRecord,
  type ProtocolDocument,
  type SlotRecord,
} from '@effectors/protocol';
import { BlobMismatch, NoRoom, type BlobStore } from './blobs.js';
import { judge, type ListingPolicy } from './moderation.js';
import type { FileListing, Store, StoredDocument, TaskRow } from './store.js';

/** One place the chain points at a document from. */
export type DocumentRole =
  | { kind: 'protocol'; task: TaskRow }
  | { kind: 'result'; task: TaskRow; slot: SlotRecord }
  | { kind: 'rejection'; task: TaskRow; slot: SlotRecord }
  | { kind: 'flag-note'; flag: FlagRecord };

/** The places on chain a document that lists files can belong to: only a protocol or a result lists any. */
type ListingRole = Extract<DocumentRole, { kind: 'protocol' | 'result' }>;

/**
 * What `mismatch` reads in a document: the fields that tie it to a place on
 * chain. A parsed document has them all.
 */
type DocumentTies = {
  schema: AnyDocument['schema'];
  taskId?: string;
  executor?: string;
  resultHash?: string;
  reason?: string;
};

/** The ties of a document, and nothing longer. */
const tiesIn = (document: AnyDocument): DocumentTies => {
  switch (document.schema) {
    case 'effectors.protocol/1':
      return { schema: document.schema };
    case 'effectors.result/1':
      return { schema: document.schema, taskId: document.taskId, executor: document.executor };
    case 'effectors.rejection/1':
      return { schema: document.schema, taskId: document.taskId, executor: document.executor, resultHash: document.resultHash };
    case 'effectors.flag-note/1':
      return { schema: document.schema, taskId: document.taskId, reason: document.reason };
  }
};

/** Whether anyone who asks may have something: yes, not until results open, or no. */
export type Access = 'public' | 'sealed' | 'hidden';

/** What the takedowns of this server cover: the tasks taken down, their protocols, and the files their documents list. */
type Takedowns = { tasks: ReadonlySet<string>; protocols: ReadonlySet<string>; files: ReadonlySet<string> };

const NO_TAKEDOWNS: Takedowns = { tasks: new Set(), protocols: new Set(), files: new Set() };

/** What is in one set and not in the other. */
const changed = (before: ReadonlySet<string>, after: ReadonlySet<string>): string[] => [
  ...[...before].filter((one) => !after.has(one)),
  ...[...after].filter((one) => !before.has(one)),
];

/** A document as seen from one place that points at it. */
export type DocumentState<T> =
  | { state: 'public'; document: T }
  | { state: 'sealed' | 'hidden' | 'missing' }
  | { state: 'invalid'; problem: string };

/** A refusal with the HTTP status that fits it. */
export class LibraryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type LibraryOptions = {
  now: () => number;
  /** Seconds to wait past a deadline before trusting that the chain has passed it too. */
  clockMargin: number;
  /** The largest file this server stores, in bytes. */
  maxFileBytes: number;
  /** The server stores no file of a document that lists more than this in total, in bytes. */
  maxDocumentFilesBytes: number;
  policy: ListingPolicy;
  /** Keys of the servers whose flags take a task down here, this server's own key included. */
  trusted: ReadonlySet<string>;
  /** Bytes free on the disk the server keeps its data on. Left out, the disk is not looked at. */
  freeBytes?: () => number;
  /**
   * Bytes left free for the copy of the chain: below them the server takes in
   * no document or file. Anyone can post tasks for next to nothing, and every
   * server stores their files, so nothing else keeps the disk from filling.
   */
  minFreeBytes?: number;
  /** Where the server tells its operator what a takedown reaches and which shown tasks it stopped showing. */
  log?: (line: string) => void;
};

const noRoom =() => new LibraryError(507, 'This server is short of disk space and takes in nothing new for now');

/** What the server says about bytes that are not a document. It never repeats anything from the bytes. */
const NOT_A_DOCUMENT = 'the bytes behind the hash are not a valid document of the platform';

const readAll = async (source: Readable, limit: number): Promise<Uint8Array> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new LibraryError(413, `A document is at most ${limit} bytes`);
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
};

/** Enough of the start of a file to tell a picture by. */
const PICTURE_HEAD = 12;

/** The first bytes of a stream, and a stream of all of it, those bytes included. */
async function peek(source: Readable, size: number): Promise<{ head: Uint8Array; whole: Readable }> {
  const iterator = (source as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const chunks: Buffer[] = [];
  let length = 0;
  while (length < size) {
    const next = await iterator.next();
    if (next.done) break;
    chunks.push(next.value);
    length += next.value.length;
  }
  const whole = Readable.from(
    (async function* () {
      try {
        yield* chunks;
        for (;;) {
          const next = await iterator.next();
          if (next.done) return;
          yield next.value;
        }
      } finally {
        // Whoever stops reading early lets go of the source too.
        await iterator.return?.();
      }
    })(),
  );
  return { head: new Uint8Array(Buffer.concat(chunks)).subarray(0, size), whole };
}

const best = (states: Access[]): Access =>
  states.includes('public') ? 'public' : states.includes('sealed') ? 'sealed' : 'hidden';

export class Library {
  /**
   * When the copy of the contracts was last read from the chain, in seconds
   * since the Unix epoch. What the copy says about slots is only as fresh as
   * this.
   */
  private chainSeenAt = 0;

  /**
   * The ties of each document weighed so far, by hash. A hash names the same
   * bytes for good, so they never go stale, and a document weighed again for
   * another request is not read and parsed again.
   */
  private readonly ties = new Map<string, DocumentTies>();
  /** What the takedowns covered when tasks were last judged. Null before the first time. */
  /** Tasks `noteFlagged` noted since the last judging: taken down by the flags of that look. */
  private readonly justFlagged = new Set<string>();
  private takedowns: Takedowns | null = null;

  constructor(
    private readonly store: Store,
    private readonly blobs: BlobStore,
    private readonly options: LibraryOptions,
  ) {}

  /** Tells the library that the copy of the contracts shows the chain as of `at`. */
  chainRead(at: number): void {
    this.chainSeenAt = Math.max(this.chainSeenAt, at);
  }

  // --- what a hash is

  /** Every place the chain points at this hash from. */
  documentRoles(hash: string): DocumentRole[] {
    const roles: DocumentRole[] = [];
    for (const task of this.store.tasksByProtocol(hash)) roles.push({ kind: 'protocol', task });
    for (const slot of this.store.slotsByResult(hash)) {
      const task = this.store.task(slot.taskId);
      if (task) roles.push({ kind: 'result', task, slot });
    }
    for (const slot of this.store.slotsByRejection(hash)) {
      const task = this.store.task(slot.taskId);
      if (task) roles.push({ kind: 'rejection', task, slot });
    }
    for (const flag of this.store.flagsByNote(hash)) roles.push({ kind: 'flag-note', flag });
    return roles;
  }

  /**
   * Why a document is not what a place on chain should point at, or null when
   * it is. Anyone can make the chain point at any hash, so a pointer counts
   * for nothing unless the document fits it.
   */
  mismatch(document: DocumentTies, role: DocumentRole): string | null {
    switch (role.kind) {
      case 'protocol':
        if (document.schema !== 'effectors.protocol/1') return 'a task points here, but this is not a protocol document';
        return null;
      case 'result':
        if (document.schema !== 'effectors.result/1') return 'a slot points here, but this is not a result manifest';
        if (document.taskId !== role.task.id) return 'the manifest names another task';
        if (document.executor !== role.slot.executor) return 'the manifest names another executor';
        return null;
      case 'rejection':
        if (document.schema !== 'effectors.rejection/1') return 'a rejection points here, but this is not a rejection note';
        if (document.taskId !== role.task.id || document.executor !== role.slot.executor) {
          return 'the note is about another slot';
        }
        if (document.resultHash !== role.slot.resultHash) return 'the note is about another result';
        return null;
      case 'flag-note':
        if (document.schema !== 'effectors.flag-note/1') return 'a flag points here, but this is not a flag note';
        if (document.taskId !== role.flag.taskId) return 'the note is about another task';
        if (flagReasonByCode(role.flag.reason)?.id !== document.reason) return 'the note gives another reason than the flag';
        return null;
    }
  }

  // --- what may be given out

  /**
   * True once the contract accepts no more results for a task. The copy of the
   * contract may be older than the clock, and a slot claimed since then would
   * not show in it, so time counts only up to the moment the copy was read.
   */
  private revealed(task: TaskRow): boolean {
    const knownUntil = Math.min(this.options.now(), this.chainSeenAt);
    return resultsRevealed(task, knownUntil - this.options.clockMargin);
  }

  private roleAccess(role: DocumentRole): Access {
    switch (role.kind) {
      case 'flag-note':
        return 'public';
      case 'protocol':
      case 'rejection':
        return role.task.verdict === 'listed' ? 'public' : 'hidden';
      case 'result':
        if (role.task.verdict !== 'listed') return 'hidden';
        return this.revealed(role.task) ? 'public' : 'sealed';
    }
  }

  /** The places a stored document rightly belongs to: those that point at it and that it fits. */
  private fitting(hash: string, document: AnyDocument): DocumentRole[] {
    return this.documentRoles(hash).filter((role) => this.mismatch(document, role) === null);
  }

  /** The ties of a stored document, read and parsed the first time only. Null when the server does not have it. */
  private tiesOf(hash: string): DocumentTies | null {
    const known = this.ties.get(hash);
    if (known !== undefined) return known;
    const found = this.read(hash);
    if (found === null) return null;
    const ties = tiesIn(found.document);
    this.ties.set(hash, ties);
    return ties;
  }

  /**
   * The places a document that lists files rightly belongs to. Only a protocol
   * or a result lists files, so no other place is weighed, and the document
   * is not looked at when no such place points at it.
   */
  private listingRoles(document: string): ListingRole[] {
    const roles = this.documentRoles(document).filter(
      (role): role is ListingRole => role.kind === 'protocol' || role.kind === 'result',
    );
    if (roles.length === 0) return [];
    const ties = this.tiesOf(document);
    return ties === null ? [] : roles.filter((role) => this.mismatch(ties, role) === null);
  }

  /**
   * Whether a stored document that lists files may be given out. Hidden when
   * the server does not have it. With `approvedOnly`, only the tasks the
   * operator approved count.
   */
  private documentAccess(hash: string, approvedOnly = false): Access {
    const roles = this.listingRoles(hash).filter((role) => !approvedOnly || this.store.decision(role.task.id) === 'approve');
    return best(roles.map((role) => this.roleAccess(role)));
  }

  /** Whether anyone who asks may have the bytes behind this hash. */
  access(hash: string): Access {
    const found = this.read(hash);
    if (found !== null) {
      const fitting = this.fitting(hash, found.document);
      // A document that belongs somewhere is as public as that place makes it,
      // and no more: listing its hash as a "file" elsewhere opens nothing.
      if (fitting.length > 0) return best(fitting.map((role) => this.roleAccess(role)));
    }
    // A file is as public as a document that lists it. Each document counts
    // once, however many names it lists the file under. A file a task taken
    // down here listed is given out only for tasks the operator approved:
    // listed again in a new task's protocol or result, it is not shown again
    // without the operator.
    // Not kept: what the takedowns covered last is for rejudge() to compare with.
    const covered = (this.takedowns ?? this.coverOfTakedowns()).files.has(hash);
    let access: Access = 'hidden';
    for (const document of new Set(this.store.listingsOf(hash).map((listing) => listing.document))) {
      const state = this.documentAccess(document, covered);
      if (state === 'public') return 'public';
      if (state === 'sealed') access = 'sealed';
    }
    return access;
  }

  /** A stored document, parsed. Null when the server does not have it. */
  read(hash: string): { stored: StoredDocument; document: AnyDocument } | null {
    const stored = this.store.document(hash);
    if (!stored) return null;
    const parsed = parseDocument(stored.body);
    // Stored documents were checked on the way in.
    if (!parsed.ok) throw new Error(`Stored document ${hash} no longer parses: ${parsed.problems.join('; ')}`);
    return { stored, document: parsed.document };
  }

  /**
   * The document one place on chain points at, as the server answers for it.
   * `full` is the operator's view: it shows what is hidden from everyone else.
   */
  stateFor<T extends AnyDocument>(hash: string, role: DocumentRole, full = false): DocumentState<T> {
    if (this.store.badDocument(hash) !== null) return { state: 'invalid', problem: NOT_A_DOCUMENT };
    const access = full ? 'public' : this.roleAccess(role);
    const found = this.read(hash);
    if (found === null) return { state: access === 'public' ? 'missing' : access };
    const problem = this.mismatch(found.document, role);
    if (problem !== null) return { state: 'invalid', problem };
    return access === 'public' ? { state: 'public', document: found.document as T } : { state: access };
  }

  protocolOf(task: TaskRow): ProtocolDocument | null {
    const found = this.read(task.protocolHash);
    return found?.document.schema === 'effectors.protocol/1' ? found.document : null;
  }

  /** True when the server holds the bytes of a listed file, in either of its stores. */
  hasBytes(hash: string): boolean {
    return this.store.hasFile(hash) || this.store.hasDocument(hash);
  }

  // --- taking documents and files in

  private filesListedBy(document: AnyDocument): Omit<FileListing, 'document'>[] {
    const entries =
      document.schema === 'effectors.protocol/1'
        ? (document.attachments ?? [])
        : document.schema === 'effectors.result/1'
          ? document.files
          : [];
    return entries.map((file) => ({ hash: file.sha256, name: file.name, size: file.size, mediaType: file.mediaType }));
  }

  /**
   * Stores the bytes the chain points at, if they are a document. Returns the
   * problems when they are not. Whether the document fits the place that
   * points at it is decided later, each time someone asks for it: a pointer
   * seen today may not be the only one tomorrow.
   */
  private async takeDocument(hash: string, roles: DocumentRole[], body: Uint8Array): Promise<string[] | null> {
    if ((await sha256Hex(body)) !== hash) {
      throw new LibraryError(400, 'The bytes do not hash to the address they were sent to');
    }
    const tasks = roles.flatMap((role) => (role.kind === 'protocol' ? [role.task.id] : []));
    const parsed = parseDocument(body);
    if (!parsed.ok) {
      // This verdict is about the hash itself: these are the bytes the chain
      // points at, and no other bytes ever will be.
      this.store.putBadDocument(hash, NOT_A_DOCUMENT, this.options.now());
      this.rejudge(tasks);
      return parsed.problems;
    }
    this.store.putDocument(
      { hash, schema: parsed.document.schema, body },
      this.filesListedBy(parsed.document),
      this.options.now(),
    );
    this.rejudge(tasks);
    return null;
  }

  /** Whether the disk is short of `more` bytes on top of the room kept free; with no argument, whether it is short already. */
  shortOfRoom(more = 0): boolean {
    const { freeBytes, minFreeBytes = 0 } = this.options;
    return freeBytes !== undefined && freeBytes() < minFreeBytes + more;
  }

  private roomFor(bytes: number): void {
    if (this.shortOfRoom(bytes)) throw noRoom();
  }

  /**
   * Deletes the files no document the server stores the files of lists any
   * more: those of tasks taken down, and of tasks it no longer shows. Returns
   * how many it deleted and their bytes. A task shown again takes its files
   * only from whoever uploads them again, or from another server that kept
   * them; while no other server keeps copies, the operator's backup has the
   * only other one.
   */
  async purge(): Promise<{ files: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    const keeps = new Map<string, boolean>();
    for (const file of this.store.storedFiles()) {
      const needed = this.store.listingsOf(file.hash).some((listing) => {
        let kept = keeps.get(listing.document);
        if (kept === undefined) keeps.set(listing.document, (kept = this.storesFilesOf(listing.document)));
        return kept;
      });
      if (needed) continue;
      this.store.forgetFile(file.hash);
      await this.blobs.remove(file.hash);
      files += 1;
      bytes += file.size;
    }
    return { files, bytes };
  }

  /** Whether this server stores the files a document lists. */
  private storesFilesOf(document: string): boolean {
    const total = this.store.filesOf(document).reduce((sum, file) => sum + file.size, 0);
    if (total > this.options.maxDocumentFilesBytes) return false;
    // Files are kept for tasks that are shown, or may be once the operator has looked.
    return this.listingRoles(document).some((role) => role.task.verdict === 'listed' || role.task.verdict === 'held');
  }

  private async takeFile(hash: string, listings: FileListing[], source: Readable, declared?: number): Promise<void> {
    // Each document is weighed once, however many names it lists the file under.
    const storing = new Set(
      [...new Set(listings.map((listing) => listing.document))].filter((document) => this.storesFilesOf(document)),
    );
    const wanted = listings.filter((listing) => storing.has(listing.document));
    if (wanted.length === 0) {
      throw new LibraryError(403, 'This server does not store the files of that document');
    }
    const listed = Math.max(...wanted.map((listing) => listing.size));
    if (Math.min(...wanted.map((listing) => listing.size)) > this.options.maxFileBytes) {
      throw new LibraryError(413, `This server stores files of at most ${this.options.maxFileBytes} bytes`);
    }
    const limit = Math.min(listed, this.options.maxFileBytes);
    this.roomFor(limit);
    const tooLong = `Not accepted: the file is longer than the ${limit} bytes its document lists`;
    // Say no before reading anything when the sender has told us the length.
    // A picture may come with its metadata, longer than the bytes listed.
    if (declared !== undefined && declared > this.options.maxFileBytes) throw new LibraryError(400, tooLong);
    const { head, whole } = await peek(source, PICTURE_HEAD);

    if (pictureFormat(head) === null) {
      if (declared !== undefined && declared > limit) {
        whole.destroy();
        throw new LibraryError(400, tooLong);
      }
      await this.keepFile(hash, limit, whole);
      return;
    }

    // A picture is kept without its metadata, and the bytes its document
    // lists are the cleaned ones. Whatever arrives is cleaned here, and only
    // the cleaned bytes are kept. It may come longer than the bytes listed,
    // so it waits on disk, and pictures are cleaned in memory one at a time:
    // a burst of uploads cannot fill the memory.
    let received: string;
    try {
      received = await this.blobs.scratch(whole, this.options.maxFileBytes);
    } catch (error) {
      if (error instanceof BlobMismatch) throw new LibraryError(413, `This server stores files of at most ${this.options.maxFileBytes} bytes`);
      if (error instanceof NoRoom) throw noRoom();
      throw error;
    }
    try {
      await this.oneAtATime(async () => {
        let clean: Uint8Array;
        try {
          clean = withoutMetadata(new Uint8Array(await readFile(received)));
        } catch (error) {
          if (error instanceof PictureError) throw new LibraryError(400, `Not accepted: ${error.message}`);
          throw error;
        }
        if (clean.length > limit) {
          throw new LibraryError(400, `Not accepted: the picture without its metadata is longer than the ${limit} bytes its document lists`);
        }
        await this.keepFile(
          hash,
          limit,
          Readable.from([Buffer.from(clean.buffer, clean.byteOffset, clean.length)]),
          'the picture, once its metadata is taken out, does not hash to the address it was sent to. A document lists a JPEG, PNG or WebP picture by the hash of its bytes without metadata',
        );
      });
    } finally {
      await this.blobs.drop(received);
    }
  }

  private cleaning: Promise<unknown> = Promise.resolve();

  /** Runs one piece of work after the one before it has finished, whatever became of it. */
  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.cleaning.then(work);
    this.cleaning = turn.catch(() => undefined);
    return turn;
  }

  private async keepFile(hash: string, limit: number, source: Readable, mismatch?: string): Promise<void> {
    try {
      const size = await this.blobs.put(hash, limit, source);
      this.store.putFile(hash, size, this.options.now());
    } catch (error) {
      if (error instanceof BlobMismatch) throw new LibraryError(400, `Not accepted: ${mismatch ?? error.message}`);
      if (error instanceof NoRoom) throw noRoom();
      throw error;
    }
  }

  /**
   * Takes in the bytes for a hash, from an upload or from another server.
   * Returns false when the server already had them. Throws `LibraryError`
   * with status 404 when nothing points at the hash. `declared` is the length
   * the sender announced, if it did.
   */
  async take(hash: string, source: Readable, declared?: number): Promise<boolean> {
    const roles = this.documentRoles(hash);
    const listings = this.store.listingsOf(hash);
    const asDocument = roles.length > 0 && !this.store.hasDocument(hash) && this.store.badDocument(hash) === null;
    const asFile = listings.length > 0 && !this.store.hasFile(hash);

    if (asDocument) {
      this.roomFor(MAX_DOCUMENT_BYTES);
      if (declared !== undefined && declared > MAX_DOCUMENT_BYTES && !asFile) {
        throw new LibraryError(413, `A document is at most ${MAX_DOCUMENT_BYTES} bytes`);
      }
      if (declared === undefined || declared <= MAX_DOCUMENT_BYTES) {
        // Bytes longer than any document are no document, but they may still
        // be a file a document lists here: those go on to the files whole.
        const { head, whole } = await peek(source, MAX_DOCUMENT_BYTES + 1);
        if (head.length > MAX_DOCUMENT_BYTES && asFile) {
          await this.takeFile(hash, listings, whole, declared);
          return true;
        }
        const body = await readAll(whole, MAX_DOCUMENT_BYTES);
        const problems = await this.takeDocument(hash, roles, body);
        if (problems === null) return true;
        // Not a document. The same bytes may still be a file some document lists.
        if (!asFile) throw new LibraryError(422, `Not accepted: ${problems.slice(0, 5).join('; ')}`);
        await this.takeFile(hash, listings, Readable.from([Buffer.from(body)]), body.length);
        return true;
      }
    }
    if (asFile) {
      await this.takeFile(hash, listings, source, declared);
      return true;
    }

    if (this.hasBytes(hash)) {
      source.resume();
      return false;
    }
    // The stream is left unread: the caller may look at the chain and try again.
    if (roles.length > 0) throw new LibraryError(422, `Not accepted: ${NOT_A_DOCUMENT}`);
    throw new LibraryError(404, 'Nothing points at this hash: no task, slot or flag, and no stored document');
  }

  /** The bytes behind a hash, from whichever store has them. */
  open(hash: string): { bytes: Uint8Array } | { stream: Readable; size: number } | null {
    const document = this.store.document(hash);
    if (document) return { bytes: document.body };
    const size = this.store.fileSize(hash);
    return size === null ? null : { stream: this.blobs.read(hash), size };
  }

  // --- listing tasks

  /** The tasks taken down here: by the operator, or by a flag of a server it trusts. */
  private takenDown(): Set<string> {
    const ids = new Set(this.store.hiddenTasks());
    for (const flag of this.store.flags()) if (this.options.trusted.has(flag.server)) ids.add(flag.taskId);
    return ids;
  }

  /** The results a task has on the chain as the copy has it. */
  private resultsOf(taskId: string): string[] {
    return this.store.slotsOf(taskId).flatMap((slot) => (slot.resultHash === null ? [] : [slot.resultHash]));
  }

  /**
   * Notes, for each task just taken down, the results it has on the chain,
   * and forgets the note of a task no longer taken down. Returns the tasks
   * just taken down.
   */
  private noteTakedowns(ids: ReadonlySet<string>): string[] {
    const noted = this.store.takedowns();
    const fresh = [...ids].filter((id) => !noted.has(id) || this.justFlagged.has(id));
    for (const id of ids) if (!noted.has(id)) this.store.keepTakedown(id, this.resultsOf(id));
    for (const id of noted.keys()) if (!ids.has(id)) this.store.forgetTakedown(id);
    this.justFlagged.clear();
    return fresh;
  }

  /**
   * Called with the flags a look at the chain brings, before what changed in
   * the escrow is taken in: a flag of a server this one trusts covers the
   * results this server knew of when it learned of the flag, not those that
   * came in with it.
   */
  noteFlagged(flags: readonly { taskId: string; server: string }[]): void {
    const noted = this.store.takedowns();
    for (const flag of flags) {
      if (!this.options.trusted.has(flag.server) || noted.has(flag.taskId)) continue;
      const results = this.resultsOf(flag.taskId);
      this.store.keepTakedown(flag.taskId, results);
      noted.set(flag.taskId, results);
      this.justFlagged.add(flag.taskId);
    }
  }

  /**
   * What these tasks taken down here held: their protocols, and every file
   * their protocol lists and the results they had when they were taken down
   * list. A result handed in later covers nothing: anyone can take a free
   * place of a task taken down and hand in a result that lists another
   * task's files. Worked out from the decisions and the flags as they are, so
   * that restoring a task or withdrawing a flag frees what it covered. Only
   * the operator and the servers it trusts take tasks down, so nobody else
   * can make this long.
   */
  private coverOf(ids: ReadonlySet<string>): Takedowns {
    const noted = this.store.takedowns();
    const protocols = new Set<string>();
    const files = new Set<string>();
    for (const id of ids) {
      const task = this.store.task(id);
      if (!task) continue;
      protocols.add(task.protocolHash);
      const results = new Set(noted.get(id) ?? this.resultsOf(id));
      const roles: ListingRole[] = [
        { kind: 'protocol', task },
        ...this.store
          .slotsOf(id)
          .flatMap((slot) => (slot.resultHash !== null && results.has(slot.resultHash) ? [{ kind: 'result' as const, task, slot }] : [])),
      ];
      for (const role of roles) {
        const document = role.kind === 'protocol' ? task.protocolHash : role.slot.resultHash!;
        // Only a document that fits its place: a pointer at someone else's document covers nothing of it.
        const ties = this.tiesOf(document);
        if (ties === null || this.mismatch(ties, role) !== null) continue;
        for (const listing of this.store.filesOf(document)) files.add(listing.hash);
      }
    }
    return { tasks: new Set(ids), protocols, files };
  }

  private coverOfTakedowns(): Takedowns {
    return this.coverOf(this.takenDown());
  }

  /** The tasks whose protocol is one of these, or lists one of these files. */
  private tasksHolding(protocols: string[], files: string[]): string[] {
    const ids = new Set<string>();
    for (const hash of protocols) for (const task of this.store.tasksByProtocol(hash)) ids.add(task.id);
    for (const hash of files) {
      for (const listing of this.store.listingsOf(hash)) for (const task of this.store.tasksByProtocol(listing.document)) ids.add(task.id);
    }
    return [...ids];
  }

  /** Why a task holds what a task taken down here held, or null. */
  private takedownTie(task: TaskRow, protocol: ProtocolDocument | null, takedowns: Takedowns): string | null {
    if (takedowns.protocols.has(task.protocolHash)) return 'its protocol is that of a task taken down here';
    if ((protocol?.attachments ?? []).some((file) => takedowns.files.has(file.sha256))) return 'it lists a file of a task taken down here';
    return null;
  }

  /**
   * The tasks not taken down and not approved whose documents hold one of
   * these protocols or files: a protocol of theirs waits for the operator,
   * and a file they list only in a result is served for them once the
   * operator approves them.
   */
  private sharing(protocols: string[], files: string[], takedowns: Takedowns): string[] {
    const ids = new Set<string>();
    for (const hash of protocols) for (const task of this.store.tasksByProtocol(hash)) ids.add(task.id);
    for (const hash of files) {
      for (const listing of this.store.listingsOf(hash)) for (const role of this.listingRoles(listing.document)) ids.add(role.task.id);
    }
    return [...ids].filter((id) => !takedowns.tasks.has(id) && this.store.decision(id) !== 'approve');
  }

  /**
   * Decides again whether each of these tasks is shown. When what the
   * takedowns cover has changed since the last time, the tasks that hold what
   * was added or freed are decided again too. Returns the tasks that hold
   * what a takedown has just started to cover, for the operator to look at:
   * the takedown reaches them too, whether they are a copy or an honest task
   * whose file someone else listed. Costs as much as there are takedowns,
   * which only the operator and the servers it trusts make. Both those tasks
   * and the shown tasks that now wait for the operator go to the log: the
   * first start of a build that judges otherwise says there what it held.
   */
  rejudge(taskIds: Iterable<string>): string[] {
    const first = this.takedowns === null;
    const before = this.takedowns ?? NO_TAKEDOWNS;
    const takenDown = this.takenDown();
    const fresh = this.noteTakedowns(takenDown);
    const takedowns = this.coverOf(takenDown);
    this.takedowns = takedowns;
    const ids = new Set(taskIds);
    for (const id of this.tasksHolding(changed(before.protocols, takedowns.protocols), changed(before.files, takedowns.files))) ids.add(id);
    const withdrawn: string[] = [];
    for (const id of ids) {
      const task = this.store.task(id);
      if (!task) continue;
      const protocol = this.protocolOf(task);
      const stored = protocol === null ? this.read(task.protocolHash) : null;
      const { verdict, reason } = judge({
        task,
        protocol,
        badProtocol:
          this.store.badDocument(task.protocolHash) ??
          (stored ? `the hash leads to a ${stored.document.schema} document, not a protocol` : null),
        flags: this.store.flagsOf(id),
        trusted: this.options.trusted,
        decision: this.store.decision(id),
        takedownTie: this.takedownTie(task, protocol, takedowns),
        policy: this.options.policy,
      });
      if (verdict !== task.verdict || reason !== task.verdictReason || (protocol?.title ?? null) !== task.title) {
        this.store.setVerdict(id, verdict, reason, protocol?.title ?? null);
      }
      if (task.verdict === 'listed' && verdict === 'held') withdrawn.push(id);
    }
    const log = this.options.log ?? (() => {});
    if (withdrawn.length > 0) {
      log(`${withdrawn.length} task(s) shown until now wait for the operator (npm run operator -- queue): ${withdrawn.join(', ')}`);
    }
    const added = (now: ReadonlySet<string>, was: ReadonlySet<string>) => [...now].filter((hash) => !was.has(hash));
    // At a start, what the tasks taken down since the last run cover is new;
    // what the others covered was told before, or at the first start of a
    // build that notes takedowns.
    const reach = first ? this.coverOf(new Set(fresh)) : takedowns;
    const was = first ? NO_TAKEDOWNS : before;
    const sharing = this.sharing(added(reach.protocols, was.protocols), added(reach.files, was.files), takedowns);
    if (sharing.length > 0) {
      log(
        `a takedown now covers what ${sharing.length} more task(s) hold; their protocols wait for the operator, ` +
          `and a file they list in a result is served once the operator approves them: ${sharing.join(', ')}`,
      );
    }
    return sharing;
  }

  rejudgeAll(): void {
    this.rejudge(this.store.allTasks().map((task) => task.id));
  }

  // --- what is missing

  /**
   * Hashes this server should have and does not, and that another server
   * could give it now. Sealed results are left out: no honest server hands
   * them over yet.
   */
  missing(): string[] {
    const missing = new Set<string>();
    const wantDocument = (hash: string | null) => {
      if (hash === null || this.store.hasDocument(hash) || this.store.badDocument(hash) !== null) return;
      // A file kept here under this hash, checked against it on the way in,
      // that is longer than any document: no server has a document there.
      if ((this.store.fileSize(hash) ?? 0) > MAX_DOCUMENT_BYTES) return;
      missing.add(hash);
    };

    for (const task of this.store.allTasks()) {
      if (task.verdict === 'pending') wantDocument(task.protocolHash);
      if (task.verdict !== 'listed') continue;
      const revealed = this.revealed(task);
      for (const slot of this.store.slotsOf(task.id)) {
        if (revealed) wantDocument(slot.resultHash);
        wantDocument(slot.rejectionHash);
      }
    }
    for (const flag of this.store.flags()) wantDocument(flag.noteHash);

    const stores = new Map<string, boolean>();
    for (const listing of this.store.allListings()) {
      if (this.hasBytes(listing.hash) || listing.size > this.options.maxFileBytes) continue;
      let wanted = stores.get(listing.document);
      if (wanted === undefined) {
        wanted = this.storesFilesOf(listing.document) && this.documentAccess(listing.document) === 'public';
        stores.set(listing.document, wanted);
      }
      if (wanted) missing.add(listing.hash);
    }
    return [...missing];
  }
}

