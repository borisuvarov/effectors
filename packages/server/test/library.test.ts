import { describe, expect, it, vi } from 'vitest';
import {
  encodeDocument,
  sha256Hex,
  type ProtocolDocument,
  type ResultManifest,
  type SlotRecord,
  type TaskRecord,
} from '@effectors/protocol';
import type { BlobStore } from '../src/blobs.js';
import { Library } from '../src/library.js';
import { Store } from '../src/store.js';
import { T0, protocol, result } from './support.js';

// The library on its own, over a store in memory: no chain, no network.

const FILE = 'ab'.repeat(32);
const CUSTOMER = `0x${'1'.repeat(40)}`;
const EXECUTOR = `0x${'2'.repeat(40)}`;
const OTHER = `0x${'3'.repeat(40)}`;

const idOf = (n: number) => n.toString(16).padStart(64, '0');
const listing = (name: string) => ({ name, sha256: FILE, size: 100, mediaType: 'text/csv' });

const taskRecord = (id: string, protocolHash: string, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  customer: CUSTOMER,
  protocolHash,
  category: 1,
  reward: '1',
  slots: 1,
  claimed: 0,
  submitted: 0,
  payable: 0,
  claimDeadline: T0 + 100,
  submitDeadline: T0 + 200,
  reviewDeadline: T0 + 300,
  closed: false,
  refunded: false,
  minPaid: 0,
  ...overrides,
});

/** Stores a document with the files it lists, as the library does once it has checked one. */
async function keep(store: Store, document: ProtocolDocument | ResultManifest): Promise<string> {
  const body = encodeDocument(document);
  const hash = await sha256Hex(body);
  const files = document.schema === 'effectors.protocol/1' ? (document.attachments ?? []) : document.files;
  store.putDocument(
    { hash, schema: document.schema, body },
    files.map((file) => ({ hash: file.sha256, name: file.name, size: file.size, mediaType: file.mediaType })),
    T0,
  );
  return hash;
}

const libraryOf = (store: Store) =>
  new Library(store, {} as BlobStore, {
    now: () => T0,
    clockMargin: 0,
    maxFileBytes: 1_000_000,
    maxDocumentFilesBytes: 10_000_000,
    policy: 'open',
    trusted: new Set(),
  });

describe('the library', () => {
  it('weighs each document that lists a file once, and reads none of them again for the next request', async () => {
    const store = new Store(':memory:');
    const library = libraryOf(store);
    const documents = [
      // One document lists the file under two names.
      protocol({ title: 'Task 0', attachments: [listing('a.csv'), listing('b.csv')] }),
      protocol({ title: 'Task 1', attachments: [listing('a.csv')] }),
      protocol({ title: 'Task 2', attachments: [listing('a.csv')] }),
    ];
    const hashes: string[] = [];
    for (const document of documents) hashes.push(await keep(store, document));
    const ids = hashes.map((_, n) => idOf(n + 1));
    store.applyEscrow({ tasks: hashes.map((hash, n) => taskRecord(ids[n]!, hash)), slots: [] }, T0);
    for (const id of ids) store.setVerdict(id, 'held', null, null);

    const reads = vi.spyOn(store, 'document');
    const roles = vi.spyOn(store, 'tasksByProtocol');
    const bodiesRead = () => reads.mock.calls.map(([hash]) => hash).filter((hash) => hash !== FILE);

    expect(library.access(FILE)).toBe('hidden');
    expect(bodiesRead().sort()).toEqual([...hashes].sort());
    // The document that lists the file twice is weighed once.
    expect(roles.mock.calls.filter(([hash]) => hash === hashes[0])).toHaveLength(1);

    expect(library.access(FILE)).toBe('hidden');
    expect(bodiesRead()).toHaveLength(hashes.length);

    // What the chain and the operator say is still read afresh each time.
    store.setVerdict(ids[2]!, 'listed', null, null);
    expect(library.access(FILE)).toBe('public');
    expect(bodiesRead()).toHaveLength(hashes.length);
  });

  it('still opens a file only through a manifest that names the slot it is handed in for', async () => {
    const store = new Store(':memory:');
    const library = libraryOf(store);
    const protocolHash = await keep(store, protocol());
    const taskId = idOf(1);
    const manifest = await keep(store, result(taskId, OTHER, { files: [listing('log.csv')] }));
    const slot = (id: number, executor: string): SlotRecord => ({
      id: idOf(100 + id),
      taskId,
      executor,
      resultHash: manifest,
      rejectionHash: null,
      status: 'submitted',
    });
    const task = taskRecord(taskId, protocolHash, { closed: true, claimed: 2, submitted: 2, slots: 2 });
    store.applyEscrow({ tasks: [task], slots: [slot(1, EXECUTOR)] }, T0);
    store.setVerdict(taskId, 'listed', null, null);

    // The manifest names another executor than the one whose slot points at it.
    expect(library.access(FILE)).toBe('hidden');
    expect(library.access(FILE)).toBe('hidden');

    store.applyEscrow({ tasks: [task], slots: [slot(1, EXECUTOR), slot(2, OTHER)] }, T0);
    expect(library.access(FILE)).toBe('public');
  });
});
