// From what a person typed and picked to the result manifest that goes on
// record, with everything that stops it said in plain words.

import {
  MIN_PHOTOS,
  PHOTO_FILE_ID,
  ResultManifest,
  checkDocument,
  checkResultAgainstProtocol,
  type ProtocolDocument,
} from '@effectors/protocol';
import { formatBytes } from './format';

export type MeasurementEntry = { value: string; uncertainty: string; note: string };

/** The text fields of the result form, as typed. */
export type ResultDraft = {
  summary: string;
  conditions: string;
  deviations: string[];
  /** By the `id` of the measurement in the protocol. */
  measurements: Record<string, MeasurementEntry>;
};

/** What a manifest needs to know about a picked file. */
export type FileFacts = {
  name: string;
  size: number;
  mediaType: string;
  sha256: string;
  answers: string | null;
};

export type Limits = { fileBytes: number; documentFilesBytes: number };

export const emptyDraft = (): ResultDraft => ({ summary: '', conditions: '', deviations: [], measurements: {} });

export const emptyMeasurement = (): MeasurementEntry => ({ value: '', uncertainty: '', note: '' });

/**
 * What was typed for a measurement, if anything. The customer picks the ids,
 * and one such as "constructor" names something every object has: only an
 * entry of the draft's own counts.
 */
export const typedFor = (draft: ResultDraft, id: string): MeasurementEntry | undefined =>
  Object.hasOwn(draft.measurements, id) ? draft.measurements[id] : undefined;

/** A number as typed, or why the text cannot be taken for one. */
export type NumberRead = number | 'empty' | 'not-a-number' | 'two-readings';

const THOUSANDS_SPACE = /[ \u00a0\u202f]/g;

/**
 * Reads a number the way people write them: "998.4", "998,4", "9.984e2",
 * "−3", "12 500". A result is handed in once and a wrong reading cannot be
 * taken back, so a text two habits read differently is not guessed at:
 * "1,234" is one and a bit to some and over a thousand to others.
 */
export function readNumber(text: string): NumberRead {
  let cleaned = text.trim().replace(/−/g, '-');
  if (cleaned === '') return 'empty';
  // Spaces only where they separate thousands.
  if (/\s/.test(cleaned)) {
    if (!/^[+-]?\d{1,3}([ \u00a0\u202f]\d{3})+([.,]\d+)?$/.test(cleaned)) return 'not-a-number';
    cleaned = cleaned.replace(THOUSANDS_SPACE, '');
  }
  if (cleaned.includes(',')) {
    if (cleaned.split(',').length !== 2) return 'not-a-number';
    if (cleaned.includes('.') || /^[+-]?[1-9]\d{0,2},\d{3}$/.test(cleaned)) return 'two-readings';
    cleaned = cleaned.replace(',', '.');
  }
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(cleaned)) return 'not-a-number';
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : 'not-a-number';
}

/** The number in a text, or null when there is none to be sure of. */
export function parseNumber(text: string): number | null {
  const read = readNumber(text);
  return typeof read === 'number' ? read : null;
}

/** What to tell the person about a text that was not taken for a number. */
const numberAdvice = (read: NumberRead): string => {
  if (read === 'empty') return 'is missing';
  if (read === 'two-readings') {
    return 'can be read two ways. Write it with a point before the decimals and nothing between thousands, like 1234.5 or 1.234';
  }
  return 'is not a number';
};

/**
 * How a typed number was read, when that is not what was typed: "998,4" is
 * shown as 998.4. Null when there is nothing to add.
 */
export function readAs(text: string): string | null {
  const read = readNumber(text);
  if (typeof read !== 'number') return read === 'two-readings' ? 'can be read two ways' : null;
  const plain = String(read);
  return plain === text.trim().replace(/−/g, '-').replace(/^\+/, '') ? null : `read as ${plain}`;
}

export type Built = { manifest: ResultManifest; problems: [] } | { manifest: null; problems: string[] };

/**
 * Builds the manifest for a task from the form. With problems there is no
 * manifest: each one tells the person what to change.
 */
export function buildManifest(input: {
  taskId: string;
  executor: string;
  protocol: ProtocolDocument;
  draft: ResultDraft;
  files: FileFacts[];
  limits: Limits;
}): Built {
  const { protocol, draft, files, limits } = input;
  const problems: string[] = [];

  if (!draft.summary.trim()) problems.push('Describe what you did and what happened.');

  const measurements: ResultManifest['measurements'] = [];
  for (const wanted of protocol.measurements) {
    const entry = typedFor(draft, wanted.id);
    const typed = entry !== undefined && (entry.value.trim() !== '' || entry.uncertainty.trim() !== '' || entry.note.trim() !== '');
    if (!typed) continue;
    const value = readNumber(entry.value);
    if (typeof value !== 'number') {
      problems.push(`The value of "${wanted.name}" ${numberAdvice(value)}.`);
      continue;
    }
    let uncertainty: number | undefined;
    if (entry.uncertainty.trim() !== '') {
      const parsed = readNumber(entry.uncertainty);
      if (typeof parsed !== 'number') {
        problems.push(`The uncertainty of "${wanted.name}" ${numberAdvice(parsed)}.`);
        continue;
      }
      if (parsed < 0) {
        problems.push(`The uncertainty of "${wanted.name}" must be zero or more.`);
        continue;
      }
      uncertainty = parsed;
    }
    measurements.push({
      id: wanted.id,
      value,
      unit: wanted.unit,
      ...(uncertainty !== undefined && { uncertainty }),
      ...(entry.note.trim() && { note: entry.note.trim() }),
    });
  }

  const photos = new Set(files.filter((file) => file.answers === PHOTO_FILE_ID).map((file) => file.sha256)).size;
  if (photos < MIN_PHOTOS) {
    problems.push(
      `Add photos of the work: at least ${MIN_PHOTOS}, each from a different angle. ${photos === 0 ? 'There are none yet' : `There ${photos === 1 ? 'is 1' : `are ${photos}`} so far`}.`,
    );
  }
  for (const wanted of protocol.resultFiles) {
    if (wanted.required && !files.some((file) => file.answers === wanted.id)) {
      problems.push(`A file is missing: ${wanted.description}`);
    }
  }
  const names = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (names.has(file.name)) problems.push(`Two files are named "${file.name}". Rename one of them.`);
    names.add(file.name);
    if (file.size > limits.fileBytes) {
      problems.push(`"${file.name}" is ${formatBytes(file.size)}; this server takes files up to ${formatBytes(limits.fileBytes)}.`);
    }
    total += file.size;
  }
  if (total > limits.documentFilesBytes) {
    problems.push(
      `The files are ${formatBytes(total)} together; this server takes up to ${formatBytes(limits.documentFilesBytes)} for one result.`,
    );
  }

  const conditions = draft.conditions.trim();
  const candidate = {
    schema: 'effectors.result/1',
    taskId: input.taskId,
    executor: input.executor,
    summary: draft.summary.trim(),
    deviations: draft.deviations.map((text) => text.trim()).filter(Boolean),
    ...(conditions && { conditions }),
    measurements,
    files: files.map((file) => ({
      name: file.name,
      sha256: file.sha256,
      size: file.size,
      mediaType: file.mediaType,
      ...(file.answers !== null && { answers: file.answers }),
    })),
  };
  if (problems.length > 0) return { manifest: null, problems };

  // Whatever the checks above did not foresee: a text that is too long, a file name the format refuses.
  const checked = checkDocument(ResultManifest, candidate);
  if (!checked.ok) return { manifest: null, problems: checked.problems.map((problem) => `The result does not fit the format: ${problem}`) };
  const unfit = checkResultAgainstProtocol(protocol, checked.document);
  if (unfit.length > 0) return { manifest: null, problems: unfit.map((problem) => `The result does not answer the protocol: ${problem}`) };
  return { manifest: checked.document, problems: [] };
}
