import { describe, expect, it } from 'vitest';
import {
  MAX_DOCUMENT_BYTES,
  PHOTO_FILE_ID,
  checkDocument,
  checkResultAgainstProtocol,
  encodeDocument,
  encodeValue,
  hashDocument,
  jsonSchemaOf,
  parseDocument,
  ProtocolDocument,
  sha256Hex,
  utf8,
  type ResultManifest,
} from '../src/index.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);
const HASH_E = 'e'.repeat(64);
const ADDRESS_B = `0x${'b'.repeat(40)}`;

const protocol = (overrides: Partial<ProtocolDocument> = {}): ProtocolDocument => ({
  schema: 'effectors.protocol/1',
  title: 'Discharge curve of a CR2032 cell under a 1 kΩ load',
  category: 'physical-measurement',
  objective: 'Measure how the voltage of a fresh CR2032 cell falls over 24 hours under a constant 1 kΩ load.',
  equipment: [{ name: 'Multimeter or data logger', specification: 'Resolution of 1 mV or better' }],
  materials: [{ name: 'CR2032 cell', quantity: '1', specification: 'New, from a sealed pack' }],
  steps: [
    { text: 'Connect the cell to the resistor and start logging the voltage every 60 s.', minutes: 10 },
    { text: 'Log for 24 hours without touching the setup.', minutes: 1440 },
  ],
  measurements: [
    { id: 'v-start', name: 'Voltage at the start', unit: 'V' },
    { id: 'v-end', name: 'Voltage after 24 hours', unit: 'V' },
  ],
  resultFiles: [
    { id: 'log', description: 'Voltage log', format: 'CSV with columns t_s, v_mV', required: true },
    { id: 'screen', description: 'Photo of the logger screen at the end', format: 'JPEG', required: false },
  ],
  acceptance: ['The log covers 24 hours with no gap longer than 5 minutes.'],
  safety: { hazards: [], precautions: ['Do not short the cell.'] },
  ...overrides,
});

const result = (overrides: Partial<ResultManifest> = {}): ResultManifest => ({
  schema: 'effectors.result/1',
  taskId: HASH_A,
  executor: ADDRESS_B,
  summary: 'Logged for 24 h 10 min at 21 °C.',
  deviations: [],
  measurements: [
    { id: 'v-start', value: 3.21, unit: 'V', uncertainty: 0.01 },
    { id: 'v-end', value: 2.84, unit: 'V' },
  ],
  files: [
    { name: 'log.csv', sha256: HASH_A, size: 51_200, mediaType: 'text/csv', answers: 'log' },
    ...photos(HASH_C, HASH_D, HASH_E),
  ],
  ...overrides,
});

function photos(...hashes: string[]): ResultManifest['files'] {
  return hashes.map((sha256, index) => ({
    name: `side-${index + 1}.jpg`,
    sha256,
    size: 2_000_000,
    mediaType: 'image/jpeg',
    answers: PHOTO_FILE_ID,
  }));
}

describe('documents', () => {
  it('reads back the document it encoded', () => {
    const parsed = parseDocument(encodeDocument(protocol()));

    expect(parsed).toEqual({ ok: true, document: protocol() });
  });

  it('addresses a document by the SHA-256 of its encoded bytes', async () => {
    const bytes = encodeDocument(result());

    expect(await hashDocument(result())).toBe(await sha256Hex(bytes));
    expect(await hashDocument(result())).not.toBe(await hashDocument(result({ summary: 'Another run.' })));
  });

  it.each([
    ['a category outside the accepted list', { category: 'gene-editing' }, 'category'],
    ['no steps', { steps: [] }, 'steps'],
    ['no measurements', { measurements: [] }, 'measurements'],
    ['no acceptance criteria', { acceptance: [] }, 'acceptance'],
    ['a blank title', { title: '   ' }, 'title'],
    ['a title over two lines', { title: 'One\nTwo' }, 'title'],
    ['a field nobody defined', { contact: 'write to me at …' }, 'contact'],
    [
      'two measurements with one id',
      {
        measurements: [
          { id: 'v', name: 'First', unit: 'V' },
          { id: 'v', name: 'Second', unit: 'V' },
        ],
      },
      'measurements',
    ],
  ])('refuses a protocol with %s', (_name, overrides, where) => {
    const parsed = parseDocument(encodeValue({ ...protocol(), ...overrides }));

    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? [] : parsed.problems.join('\n')).toContain(where);
  });

  it('refuses a protocol without a safety section', () => {
    const { safety: _safety, ...rest } = protocol();

    expect(parseDocument(encodeValue(rest)).ok).toBe(false);
  });

  it.each([
    ['a task id that is not a hash', { taskId: 'task-1' }],
    ['an upper-case address', { executor: `0x${'B'.repeat(40)}` }],
    ['an executor key written as a hash', { executor: 'b'.repeat(64) }],
    ['a file name with a path', { files: [{ name: '../log.csv', sha256: HASH_A, size: 1, mediaType: 'text/csv' }] }],
    [
      'two files with one name',
      {
        files: [
          { name: 'log.csv', sha256: HASH_A, size: 1, mediaType: 'text/csv' },
          { name: 'log.csv', sha256: HASH_B, size: 2, mediaType: 'text/csv' },
        ],
      },
    ],
    ['a negative file size', { files: [{ name: 'log.csv', sha256: HASH_A, size: -1, mediaType: 'text/csv' }] }],
  ])('refuses a result with %s', (_name, overrides) => {
    expect(parseDocument(encodeValue({ ...result(), ...overrides })).ok).toBe(false);
  });

  it('refuses a protocol that lists two attachments under one name', () => {
    const file = { name: 'drawing.pdf', sha256: HASH_A, size: 10, mediaType: 'application/pdf' };
    const attachments = [file, { ...file, sha256: HASH_B }];

    expect(parseDocument(encodeValue({ ...protocol(), attachments })).ok).toBe(false);
  });

  it('takes a document written one way only, so that the bytes hold nothing a check would not see', () => {
    const text = new TextDecoder().decode(encodeDocument(result()));
    // A parser keeps the last copy of a repeated key and never shows the first.
    const twice = text.replace('"summary":', '"summary": "what a reader of the raw bytes would see",\n  "summary":');

    expect(JSON.parse(twice)).toEqual(result());
    expect(parseDocument(utf8(twice))).toMatchObject({ ok: false });
    expect(parseDocument(utf8(JSON.stringify(result()))).ok).toBe(false);
    expect(parseDocument(utf8(`${text}\n`)).ok).toBe(false);
    expect(parseDocument(utf8(text)).ok).toBe(true);
  });

  it('refuses deep nesting without writing out what it would indent to', () => {
    const notWritten = {
      ok: false,
      problems: ['document is not written as JSON.stringify(value, null, 2) followed by a newline'],
    };
    const chain = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;
    const siblings = utf8(`[${Array.from({ length: 128 }, () => chain(1000)).join(',')}]\n`);
    const single = utf8(`${chain(131_000)}\n`);

    for (const bytes of [siblings, single]) {
      expect(bytes.length).toBeLessThanOrEqual(MAX_DOCUMENT_BYTES);
      expect(parseDocument(bytes)).toEqual(notWritten);
    }

    // Deep nesting written the one way is still only refused by the schema.
    let deep: unknown = [];
    for (let level = 1; level < 300; level++) deep = [deep];
    const written = encodeValue(deep);
    const parsed = parseDocument(written);

    expect(written.length).toBeLessThanOrEqual(MAX_DOCUMENT_BYTES);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? [] : parsed.problems).not.toContain(notWritten.problems[0]);
  });

  it('refuses bytes that are not JSON, an unknown schema and an oversized document', () => {
    expect(parseDocument(utf8('not json'))).toEqual({ ok: false, problems: ['document is not UTF-8 encoded JSON'] });
    expect(parseDocument(new Uint8Array([0xff, 0xfe, 0x00])).ok).toBe(false);
    expect(parseDocument(encodeValue({ schema: 'effectors.protocol/2' })).ok).toBe(false);
    expect(parseDocument(new Uint8Array(MAX_DOCUMENT_BYTES + 1)).ok).toBe(false);
  });

  it('accepts a rejection note and a flag note', () => {
    const rejection = {
      schema: 'effectors.rejection/1',
      taskId: HASH_A,
      executor: ADDRESS_B,
      resultHash: HASH_A,
      reason: 'The log stops after 3 hours; the protocol asks for 24.',
    };
    const flag = { schema: 'effectors.flag-note/1', taskId: HASH_A, reason: 'not-an-experiment', text: 'An errand.' };

    expect(parseDocument(encodeValue(rejection)).ok).toBe(true);
    expect(parseDocument(encodeValue(flag)).ok).toBe(true);
    expect(parseDocument(encodeValue({ ...flag, reason: 'dislike' })).ok).toBe(false);
  });

  it('describes each document as a JSON Schema', () => {
    const schema = jsonSchemaOf('effectors.protocol/1') as { type: string; required: string[] };

    expect(schema.type).toBe('object');
    expect(schema.required).toContain('safety');
  });
});

describe('a result against its protocol', () => {
  it('finds nothing wrong with a result that has what the protocol asks for', () => {
    expect(checkResultAgainstProtocol(protocol(), result())).toEqual([]);
  });

  it('names a required file that is missing', () => {
    expect(checkResultAgainstProtocol(protocol(), result({ files: photos(HASH_C, HASH_D, HASH_E) }))).toEqual([
      'required result file "log" is missing',
    ]);
  });

  it('asks every result for three different photos of the work', () => {
    const log = result().files[0]!;

    expect(checkResultAgainstProtocol(protocol(), result({ files: [log, ...photos(HASH_C, HASH_D)] }))).toEqual([
      'the result has 2 different photos of the work; every result needs at least 3, taken from different angles while the work is done',
    ]);
    expect(checkResultAgainstProtocol(protocol(), result({ files: [log, ...photos(HASH_C, HASH_C, HASH_D)] }))).toEqual([
      'the result has 2 different photos of the work; every result needs at least 3, taken from different angles while the work is done',
    ]);
    expect(checkResultAgainstProtocol(protocol(), result({ files: [log, ...photos(HASH_C, HASH_D, HASH_E, HASH_B)] }))).toEqual([]);
  });

  it('takes only pictures as photos', () => {
    const files = result().files.map((file) =>
      file.name === 'side-1.jpg' ? { ...file, name: 'side-1.heic', mediaType: 'image/heic' } : file,
    );

    expect(checkResultAgainstProtocol(protocol(), result({ files }))).toEqual([
      'photo "side-1.heic" is image/heic; a photo is a JPEG, PNG or WebP picture',
    ]);
  });

  it('keeps the id "photo" from protocols, for the photos of the market', () => {
    const resultFiles = [{ id: PHOTO_FILE_ID, description: 'Photo of the setup', format: 'JPEG', required: false }];

    const checked = checkDocument(ProtocolDocument, protocol({ resultFiles }));

    expect(checked.ok).toBe(false);
    expect(checked.ok ? [] : checked.problems).toEqual([
      'resultFiles: id "photo" is kept for the photos of the work that every result carries; give the file another id',
    ]);
  });

  it('names a file that answers nothing in the protocol', () => {
    const files = [
      ...result().files,
      { name: 'x.bin', sha256: HASH_B, size: 1, mediaType: 'application/octet-stream', answers: 'spectrum' },
    ];

    expect(checkResultAgainstProtocol(protocol(), result({ files }))).toEqual([
      'file answers "spectrum", which the protocol does not ask for',
    ]);
  });

  it('names a measurement the protocol does not have, and one in another unit', () => {
    const measurements = [
      { id: 'v-start', value: 3210, unit: 'mV' },
      { id: 'temperature', value: 21, unit: '°C' },
    ];

    expect(checkResultAgainstProtocol(protocol(), result({ measurements }))).toEqual([
      'measurement "v-start" is in "mV", the protocol asks for "V"',
      'measurement "temperature" is not in the protocol',
    ]);
  });
});
