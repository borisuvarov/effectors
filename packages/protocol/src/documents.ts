// The documents of the platform: what a customer publishes, what an executor
// hands in, and the notes that explain a rejection or a flag.
//
// A document is JSON. Its address is the SHA-256 of the exact bytes that were
// uploaded, so a document is never re-encoded after it is hashed. Only the
// hash goes on chain.
//
// A server shows documents to people after checking them, so the bytes may
// hold nothing a check would not see. Unknown fields are refused, and the
// bytes must be written one way only: JSON.stringify(value, null, 2) and a
// newline. That leaves no room for a second copy of a key, or for text a
// parser would skip.

import { z } from 'zod';
import { sha256Hex, utf8 } from './bytes.js';
import { CATEGORY_IDS, FLAG_REASONS, type FlagReasonId } from './categories.js';
import { PICTURE_MEDIA_TYPES } from './pictures.js';

/** A JSON document larger than this is refused. Bulk data belongs in files. */
export const MAX_DOCUMENT_BYTES = 256 * 1024;

/**
 * What a file of a result answers when it is a photo of the work. The market
 * asks every result for photos of the experiment in progress, whatever the
 * protocol says, so no protocol may use this `id` for a file of its own.
 */
export const PHOTO_FILE_ID = 'photo';

/** The fewest photos of the work a result has, each a different file and taken from a different angle. */
export const MIN_PHOTOS = 3;

const PHOTO_MEDIA_TYPES: readonly string[] = Object.values(PICTURE_MEDIA_TYPES);

const hash = z.string().regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hex characters');
/** The address of a key on chain, in lowercase. */
const address = z.string().regex(/^0x[0-9a-f]{40}$/, 'must be an address: 0x and 40 lowercase hex characters');
const notBlank = (value: string) => value.trim().length > 0;
/** One line of text. */
const line = (max: number) =>
  z.string().max(max).refine(notBlank, 'must not be blank').refine((v) => !/[\r\n]/.test(v), 'must be a single line');
/** Free text. */
const text = (max: number) => z.string().max(max).refine(notBlank, 'must not be blank');
/** A short name used to refer to an item from another document. */
const ref = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'must be lowercase letters, digits and hyphens');
// Characters that are invisible or change the direction of the text around
// them: with one of these a name can read as something it is not.
const DECEPTIVE = /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
const fileName = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => !/[\\/\u0000-\u001f]/.test(v) && v !== '.' && v !== '..', 'must be a plain file name without a path')
  .refine((v) => !DECEPTIVE.test(v), 'must not contain invisible or direction-changing characters')
  .refine((v) => v === v.trim(), 'must not begin or end with a space');

const unique = (ids: string[]): string | null => {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return null;
};

/** A file kept by servers next to a document, addressed by its hash. */
export const FileEntry = z.strictObject({
  name: fileName,
  sha256: hash,
  /** Size in bytes. */
  size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  mediaType: line(100),
  description: text(1000).optional(),
});
export type FileEntry = z.infer<typeof FileEntry>;

/**
 * The description of an experiment: enough for a qualified stranger to do the
 * work and for anyone to judge the result.
 */
export const ProtocolDocument = z
  .strictObject({
    schema: z.literal('effectors.protocol/1'),
    title: line(200),
    category: z.enum(CATEGORY_IDS),
    /** What the experiment is meant to find out. */
    objective: text(4000),
    background: text(8000).optional(),
    equipment: z
      .array(
        z.strictObject({
          name: line(200),
          specification: text(1000).optional(),
          /** True when the work can be done without it. */
          optional: z.boolean().optional(),
        }),
      )
      .max(50),
    materials: z
      .array(z.strictObject({ name: line(200), quantity: line(100).optional(), specification: text(1000).optional() }))
      .max(50),
    steps: z
      .array(z.strictObject({ text: text(4000), minutes: z.number().int().min(1).max(100_000).optional() }))
      .min(1)
      .max(100),
    /** The quantities to measure. A result refers to them by `id`. */
    measurements: z
      .array(
        z.strictObject({
          id: ref,
          name: line(200),
          /** Unit of measurement, for example "V" or "mm"; "1" for a dimensionless quantity. */
          unit: line(50),
          description: text(2000).optional(),
        }),
      )
      .min(1)
      .max(100),
    /** The data files a result must contain. A result refers to them by `id`. */
    resultFiles: z
      .array(
        z.strictObject({
          id: ref,
          description: text(1000),
          /** For example "CSV with columns t_s, v_mV" or "JPEG photo". */
          format: line(200),
          required: z.boolean(),
        }),
      )
      .min(1)
      .max(50),
    /** What makes a result acceptable. The customer may reject only on these grounds. */
    acceptance: z.array(text(1000)).min(1).max(30),
    safety: z.strictObject({
      hazards: z.array(text(1000)).max(30),
      precautions: z.array(text(1000)).max(30),
    }),
    estimatedHours: z.number().positive().max(1000).optional(),
    /** Supporting files: drawings, firmware, reference data. */
    attachments: z.array(FileEntry).max(20).optional(),
  })
  .superRefine((doc, ctx) => {
    const attachment = unique((doc.attachments ?? []).map((file) => file.name));
    if (attachment) ctx.addIssue({ code: 'custom', path: ['attachments'], message: `file name "${attachment}" is used twice` });
    const measurement = unique(doc.measurements.map((m) => m.id));
    if (measurement) ctx.addIssue({ code: 'custom', path: ['measurements'], message: `id "${measurement}" is used twice` });
    const file = unique(doc.resultFiles.map((f) => f.id));
    if (file) ctx.addIssue({ code: 'custom', path: ['resultFiles'], message: `id "${file}" is used twice` });
    if (doc.resultFiles.some((f) => f.id === PHOTO_FILE_ID)) {
      ctx.addIssue({
        code: 'custom',
        path: ['resultFiles'],
        message: `id "${PHOTO_FILE_ID}" is kept for the photos of the work that every result carries; give the file another id`,
      });
    }
  });
export type ProtocolDocument = z.infer<typeof ProtocolDocument>;

/**
 * What an executor hands in. It names its task and its executor key, so the
 * hash of someone else's result is of no use to a copier: a manifest under
 * another key is not a result for their slot.
 */
export const ResultManifest = z
  .strictObject({
    schema: z.literal('effectors.result/1'),
    taskId: hash,
    /** The executor key that holds the slot: its address. */
    executor: address,
    /** How the work went. */
    summary: text(8000),
    /** Every departure from the protocol. Empty when there was none. */
    deviations: z.array(text(2000)).max(50),
    /** Conditions that may matter: temperature, humidity, power source. */
    conditions: text(4000).optional(),
    /** Headline values. Series and raw data go in files. */
    measurements: z
      .array(
        z.strictObject({
          /** `id` of the measurement in the protocol. */
          id: ref,
          value: z.number(),
          unit: line(50),
          /** Standard uncertainty, in the same unit. */
          uncertainty: z.number().min(0).optional(),
          note: text(1000).optional(),
        }),
      )
      .max(200),
    files: z
      .array(
        FileEntry.extend({
          /**
           * `id` of the result file in the protocol this file answers, if any;
           * `photo` (PHOTO_FILE_ID) for a photo of the work in progress.
           */
          answers: ref.optional(),
        }),
      )
      .max(200),
  })
  .superRefine((doc, ctx) => {
    const name = unique(doc.files.map((f) => f.name));
    if (name) ctx.addIssue({ code: 'custom', path: ['files'], message: `file name "${name}" is used twice` });
  });
export type ResultManifest = z.infer<typeof ResultManifest>;

/** Why a customer rejected a result. Public, like the rejection itself. */
export const RejectionNote = z.strictObject({
  schema: z.literal('effectors.rejection/1'),
  taskId: hash,
  executor: address,
  resultHash: hash,
  reason: text(4000),
});
export type RejectionNote = z.infer<typeof RejectionNote>;

const FLAG_REASON_IDS = FLAG_REASONS.map((reason) => reason.id) as [FlagReasonId, ...FlagReasonId[]];

/** Why a server flagged a task. */
export const FlagNote = z.strictObject({
  schema: z.literal('effectors.flag-note/1'),
  taskId: hash,
  reason: z.enum(FLAG_REASON_IDS),
  text: text(4000),
});
export type FlagNote = z.infer<typeof FlagNote>;

export const AnyDocument = z.discriminatedUnion('schema', [ProtocolDocument, ResultManifest, RejectionNote, FlagNote]);
export type AnyDocument = z.infer<typeof AnyDocument>;
export type DocumentSchema = AnyDocument['schema'];

export const DOCUMENT_SCHEMAS = [
  'effectors.protocol/1',
  'effectors.result/1',
  'effectors.rejection/1',
  'effectors.flag-note/1',
] as const satisfies readonly DocumentSchema[];

export type Parsed<T> = { ok: true; document: T } | { ok: false; problems: string[] };

const problemsOf = (error: z.ZodError): string[] =>
  error.issues.map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message));

/**
 * Checks an already decoded value against one schema, and that it is small
 * enough to be stored once written out: a document that passes here is one
 * every server takes.
 */
export function checkDocument<T>(schema: z.ZodType<T>, value: unknown): Parsed<T> {
  const result = schema.safeParse(value);
  if (!result.success) return { ok: false, problems: problemsOf(result.error) };
  const size = new TextEncoder().encode(canonical(result.data)).length;
  if (size > MAX_DOCUMENT_BYTES) {
    return { ok: false, problems: [`document is ${size} bytes once written out; the most is ${MAX_DOCUMENT_BYTES}`] };
  }
  return { ok: true, document: result.data };
}

/** Decodes and checks the bytes of any document of the platform. */
export function parseDocument(bytes: Uint8Array): Parsed<AnyDocument> {
  if (bytes.length > MAX_DOCUMENT_BYTES) {
    return { ok: false, problems: [`document is larger than ${MAX_DOCUMENT_BYTES} bytes`] };
  }
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    return { ok: false, problems: ['document is not UTF-8 encoded JSON'] };
  }
  // Written out again, every line is indented by its depth, so a small text
  // nested deep would take hundreds of megabytes to compare. When the
  // indentation alone is longer than the text, the two cannot be equal.
  if (indentsMoreThan(value, text.length) || text !== canonical(value)) {
    return { ok: false, problems: ['document is not written as JSON.stringify(value, null, 2) followed by a newline'] };
  }
  return checkDocument(AnyDocument, value);
}

const canonical = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Whether `canonical(value)` would hold more than `budget` spaces of
 * indentation, counted without writing anything out and given up as soon as
 * the count passes the budget. `value` is what JSON.parse returned.
 */
function indentsMoreThan(value: unknown, budget: number): boolean {
  let spaces = 0;
  const pending: { item: unknown; level: number }[] = [{ item: value, level: 0 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { item, level } = next;
    if (item === null || typeof item !== 'object') continue;
    const children = Object.values(item);
    if (children.length === 0) continue;
    // Each child on a line of its own one step in, then the closing bracket
    // on a line of its own at the level of the opening one.
    spaces += children.length * 2 * (level + 1) + 2 * level;
    if (spaces > budget) return true;
    for (const child of children) pending.push({ item: child, level: level + 1 });
  }
  return false;
}

/** The one way a JSON value is written as the bytes of a document. */
export const encodeValue = (value: unknown): Uint8Array => utf8(canonical(value));

/** The bytes to upload and hash for a document. */
export const encodeDocument = (document: AnyDocument): Uint8Array => encodeValue(document);

export const hashDocument = (document: AnyDocument): Promise<string> => sha256Hex(encodeDocument(document));

/** The files of a result that are photos of the work. */
export const photosOf = (result: ResultManifest): ResultManifest['files'] =>
  result.files.filter((file) => file.answers === PHOTO_FILE_ID);

/**
 * What is wrong with a result as an answer to a protocol, as far as a program
 * can tell. An empty list does not mean the work is good, only that the
 * manifest has the shape the protocol and the market ask for.
 */
export function checkResultAgainstProtocol(protocol: ProtocolDocument, result: ResultManifest): string[] {
  const problems: string[] = [];

  const answered = new Set(result.files.map((file) => file.answers).filter((id) => id !== undefined));
  const wanted = new Map(protocol.resultFiles.map((file) => [file.id, file]));
  for (const file of protocol.resultFiles) {
    if (file.required && !answered.has(file.id)) problems.push(`required result file "${file.id}" is missing`);
  }
  for (const id of answered) {
    if (!wanted.has(id) && id !== PHOTO_FILE_ID) problems.push(`file answers "${id}", which the protocol does not ask for`);
  }

  const photos = photosOf(result);
  const different = new Set(photos.map((photo) => photo.sha256)).size;
  if (different < MIN_PHOTOS) {
    problems.push(
      `the result has ${different} different photos of the work; every result needs at least ${MIN_PHOTOS}, taken from different angles while the work is done`,
    );
  }
  for (const photo of photos) {
    if (!PHOTO_MEDIA_TYPES.includes(photo.mediaType)) {
      problems.push(`photo "${photo.name}" is ${photo.mediaType}; a photo is a JPEG, PNG or WebP picture`);
    }
  }

  const units = new Map(protocol.measurements.map((m) => [m.id, m.unit]));
  for (const measurement of result.measurements) {
    const unit = units.get(measurement.id);
    if (unit === undefined) {
      problems.push(`measurement "${measurement.id}" is not in the protocol`);
    } else if (unit !== measurement.unit) {
      problems.push(`measurement "${measurement.id}" is in "${measurement.unit}", the protocol asks for "${unit}"`);
    }
  }
  return problems;
}

/** JSON Schema of a document, for tools that want one. */
export function jsonSchemaOf(schema: DocumentSchema): unknown {
  const byName = {
    'effectors.protocol/1': ProtocolDocument,
    'effectors.result/1': ResultManifest,
    'effectors.rejection/1': RejectionNote,
    'effectors.flag-note/1': FlagNote,
  } as const;
  return z.toJSONSchema(byName[schema]);
}
