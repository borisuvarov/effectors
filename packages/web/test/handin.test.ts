import { beforeEach, describe, expect, it } from 'vitest';
import type { ResultManifest } from '@effectors/protocol';
import { clearDraft, loadDraft, loadHandedIn, reconcile, saveDraft, saveHandedIn, stillToUpload, type HandedIn } from '../src/lib/handin';

const TASK = 'a'.repeat(64);
const EXECUTOR = `0x${'b'.repeat(40)}`;
const FILE_ONE = 'c'.repeat(64);
const FILE_TWO = 'd'.repeat(64);
const HASH = 'e'.repeat(64);
const OTHER_HASH = '7'.repeat(64);

const manifest: ResultManifest = {
  schema: 'effectors.result/1',
  taskId: TASK,
  executor: EXECUTOR,
  summary: 'Done as written.',
  deviations: [],
  measurements: [],
  files: [
    { name: 'log.csv', sha256: FILE_ONE, size: 10, mediaType: 'text/csv', answers: 'log' },
    { name: 'photo.jpg', sha256: FILE_TWO, size: 20, mediaType: 'image/jpeg' },
    // The same bytes under another name are uploaded once.
    { name: 'log-copy.csv', sha256: FILE_ONE, size: 10, mediaType: 'text/csv' },
  ],
};

const record = (uploaded: string[] = []): HandedIn => ({ taskId: TASK, executor: EXECUTOR, hash: HASH, manifest, uploaded });

/** What a browser gives a page to keep things in, as far as this module uses it. */
function fakeStorage() {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
}

describe('what a browser remembers about results', () => {
  let storage: ReturnType<typeof fakeStorage>;

  beforeEach(() => {
    storage = fakeStorage();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
  });

  it('sends the manifest first, then each file once, and nothing the server has', () => {
    expect(stillToUpload(record())).toEqual([HASH, FILE_ONE, FILE_TWO]);
    expect(stillToUpload(record([HASH, FILE_TWO]))).toEqual([FILE_ONE]);
    expect(stillToUpload(record([HASH, FILE_ONE, FILE_TWO]))).toEqual([]);
  });

  it('keeps a handed-in result for the key, the task and the hash it belongs to', () => {
    expect(saveHandedIn(record([HASH]))).toBe(true);

    expect(loadHandedIn(EXECUTOR, TASK, HASH)).toEqual(record([HASH]));
    expect(loadHandedIn(EXECUTOR, TASK, OTHER_HASH)).toBeNull();
    expect(loadHandedIn(EXECUTOR, 'f'.repeat(64), HASH)).toBeNull();
    expect(loadHandedIn('9'.repeat(64), TASK, HASH)).toBeNull();
  });

  it('keeps the first record when the same task is handed in a second time', () => {
    // The first call reached the chain while the page saw only a failure; the
    // person changed a word and handed in again. The chain holds the first hash.
    const second: HandedIn = { ...record(), hash: OTHER_HASH, manifest: { ...manifest, summary: 'Done as written, twice.' } };
    saveHandedIn(record([HASH]));
    saveHandedIn(second);

    expect(loadHandedIn(EXECUTOR, TASK, HASH)).toEqual(record([HASH]));
    expect(loadHandedIn(EXECUTOR, TASK, OTHER_HASH)).toEqual(second);
  });

  it('does not take a damaged record for a result', () => {
    const [key] = (saveHandedIn(record()), [...storage.kept.keys()]);
    storage.kept.set(key!, '{"hash": "x", "uploaded": [], "manifest": {"schema": "effectors.result/1"}}');
    expect(loadHandedIn(EXECUTOR, TASK, HASH)).toBeNull();
    storage.kept.set(key!, 'not json');
    expect(loadHandedIn(EXECUTOR, TASK, HASH)).toBeNull();
  });

  it('says so when the browser did not keep a record', () => {
    storage.setItem = () => {
      throw new Error('the quota is used up');
    };

    expect(saveHandedIn(record())).toBe(false);
    expect(loadHandedIn(EXECUTOR, TASK, HASH)).toBeNull();
  });

  it('sends again what the server turns out not to have', () => {
    const all = record([HASH, FILE_ONE, FILE_TWO]);

    // A sealed result: the server says nothing about its files, so the record stands.
    expect(reconcile(all, { documentMissing: false, storedFiles: null })).toBe(all);
    expect(stillToUpload(reconcile(all, { documentMissing: true, storedFiles: null }))).toEqual([HASH]);
    expect(stillToUpload(reconcile(all, { documentMissing: false, storedFiles: [FILE_TWO] }))).toEqual([FILE_ONE]);
    expect(stillToUpload(reconcile(all, { documentMissing: false, storedFiles: [FILE_ONE, FILE_TWO] }))).toEqual([]);
  });

  it('keeps the form as it was typed, and forgets it on request', () => {
    const draft = {
      summary: 'Half written',
      conditions: '',
      deviations: ['Used another meter.'],
      measurements: { r20: { value: '998,4', uncertainty: '', note: 'first run' } },
    };
    saveDraft(EXECUTOR, TASK, draft);
    expect(loadDraft(EXECUTOR, TASK)).toEqual(draft);

    clearDraft(EXECUTOR, TASK);
    expect(loadDraft(EXECUTOR, TASK)).toEqual({ summary: '', conditions: '', deviations: [], measurements: {} });
  });

  it('reads a draft of any shape without failing', () => {
    saveDraft(EXECUTOR, TASK, { summary: 5, deviations: ['kept', 7], measurements: { r20: 'nonsense', r60: { value: 3 } } } as never);

    expect(loadDraft(EXECUTOR, TASK)).toEqual({
      summary: '',
      conditions: '',
      deviations: ['kept'],
      measurements: { r60: { value: '', uncertainty: '', note: '' } },
    });
  });

  it('works without storage, forgetting everything', () => {
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => {
        throw new Error('storage is turned off');
      },
      setItem: () => {
        throw new Error('storage is turned off');
      },
      removeItem: () => {
        throw new Error('storage is turned off');
      },
    };

    expect(saveHandedIn(record())).toBe(false);
    saveDraft(EXECUTOR, TASK, { summary: 'x', conditions: '', deviations: [], measurements: {} });
    clearDraft(EXECUTOR, TASK);
    expect(loadHandedIn(EXECUTOR, TASK, HASH)).toBeNull();
    expect(loadDraft(EXECUTOR, TASK).summary).toBe('');
  });
});
