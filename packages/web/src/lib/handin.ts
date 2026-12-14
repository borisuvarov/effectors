// What this browser remembers about results: the form as far as it was filled
// in, and each result that was handed in.
//
// The hash of a result goes on chain first and the bytes go to the server
// after, so there is a moment when the chain points at a document only this
// browser has. The record of a handed-in result is saved before the call and
// kept until every byte is on the server: an upload that was cut short can be
// finished later.
//
// A record is kept under the hash of its manifest and never written over by
// another. A call can reach the chain while the page learns only of a
// failure; if the person then hands in again, with a word changed, the first
// record is still the one the chain points at.

import { ResultManifest, checkDocument } from '@effectors/protocol';
import { emptyDraft, type ResultDraft } from './result';

export type HandedIn = {
  taskId: string;
  executor: string;
  /** Hash of the manifest: what the slot on chain holds. */
  hash: string;
  manifest: ResultManifest;
  /** Hashes the server has confirmed it holds: the manifest's own and the files'. */
  uploaded: string[];
};

/** Enough of an executor key to keep the records of two keys apart. */
const short = (executor: string) => executor.replace(/^0x/, '').slice(0, 16);
const recordKey = (executor: string, taskId: string, hash: string) => `effectors:result:${short(executor)}:${taskId}:${hash}`;
const draftKey = (executor: string, taskId: string) => `effectors:draft:${short(executor)}:${taskId}`;

const read = (key: string): unknown => {
  try {
    const text = localStorage.getItem(key);
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
};

/** False when the browser did not keep the value: its storage is full or turned off. */
const write = (key: string, value: unknown): boolean => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
};

/** The record of the result with this hash, if this browser handed it in and still has it. */
export function loadHandedIn(executor: string, taskId: string, hash: string): HandedIn | null {
  const found = read(recordKey(executor, taskId, hash)) as Partial<HandedIn> | null;
  if (!found || found.hash !== hash || !Array.isArray(found.uploaded)) return null;
  const manifest = checkDocument(ResultManifest, found.manifest);
  if (!manifest.ok) return null;
  return {
    taskId,
    executor,
    hash,
    manifest: manifest.document,
    uploaded: found.uploaded.filter((entry): entry is string => typeof entry === 'string'),
  };
}

/**
 * Keeps a record. Returns false when the browser did not keep it; before the
 * call that puts the hash on chain that has to stop everything, because then
 * nothing else holds the document.
 */
export const saveHandedIn = (record: HandedIn): boolean =>
  write(recordKey(record.executor, record.taskId, record.hash), record) &&
  loadHandedIn(record.executor, record.taskId, record.hash) !== null;

/**
 * Corrects a record by what the server shows. The record says what the server
 * confirmed at the time; a server that has lost a part since, or never had
 * it, has to be sent that part again.
 */
export function reconcile(record: HandedIn, seen: { documentMissing: boolean; storedFiles: readonly string[] | null }): HandedIn {
  const lost = (hash: string): boolean =>
    hash === record.hash ? seen.documentMissing : seen.storedFiles !== null && !seen.storedFiles.includes(hash);
  const uploaded = record.uploaded.filter((hash) => !lost(hash));
  return uploaded.length === record.uploaded.length ? record : { ...record, uploaded };
}

/** The hashes of a handed-in result the server does not hold yet, the manifest's first. */
export const stillToUpload = (record: HandedIn): string[] =>
  [record.hash, ...record.manifest.files.map((file) => file.sha256)].filter(
    (hash, index, all) => !record.uploaded.includes(hash) && all.indexOf(hash) === index,
  );

export function loadDraft(executor: string, taskId: string): ResultDraft {
  const found = read(draftKey(executor, taskId)) as Partial<ResultDraft> | null;
  const draft = emptyDraft();
  if (!found || typeof found !== 'object') return draft;
  if (typeof found.summary === 'string') draft.summary = found.summary;
  if (typeof found.conditions === 'string') draft.conditions = found.conditions;
  if (Array.isArray(found.deviations)) draft.deviations = found.deviations.filter((text) => typeof text === 'string');
  if (found.measurements && typeof found.measurements === 'object') {
    for (const [id, entry] of Object.entries(found.measurements)) {
      // Set by assignment, this key would change what the object is, not add an entry.
      if (!entry || typeof entry !== 'object' || id === '__proto__') continue;
      const { value, uncertainty, note } = entry as Record<string, unknown>;
      draft.measurements[id] = {
        value: typeof value === 'string' ? value : '',
        uncertainty: typeof uncertainty === 'string' ? uncertainty : '',
        note: typeof note === 'string' ? note : '',
      };
    }
  }
  return draft;
}

/** Keeps the form as far as it is filled in. A browser that keeps nothing only forgets it. */
export const saveDraft = (executor: string, taskId: string, draft: ResultDraft): void => {
  write(draftKey(executor, taskId), draft);
};

export const clearDraft = (executor: string, taskId: string): void => {
  try {
    localStorage.removeItem(draftKey(executor, taskId));
  } catch {
    // Nothing to forget.
  }
};
