import { describe, expect, it } from 'vitest';
import type { ProtocolDocument } from '@effectors/protocol';
import { errorMessage, formatBytes } from '../src/lib/format';
import { buildManifest, emptyDraft, parseNumber, readAs, readNumber, typedFor, type FileFacts, type ResultDraft } from '../src/lib/result';
import { DOC_GROUPS, DOCS, isDocId } from '../src/docs/contents';
import { ROLES } from '../src/landing/roles';
import { links, parseRoute } from '../src/lib/router';
import { nowInWords, scaleOf } from '../src/lib/scale';
import { formatSpan, untilText } from '../src/lib/time';
import { CLOCK_MARGIN, stageOf } from '../src/lib/work';

const TASK = 'a'.repeat(64);
const EXECUTOR = `0x${'b'.repeat(40)}`;
const LIMITS = { fileBytes: 1000, documentFilesBytes: 1500 };

const protocol: ProtocolDocument = {
  schema: 'effectors.protocol/1',
  title: 'Resistance of a 1 kΩ resistor at 20 °C and 60 °C',
  category: 'physical-measurement',
  objective: 'Find the temperature coefficient of a metal-film resistor.',
  equipment: [],
  materials: [],
  steps: [{ text: 'Measure the resistance at 20 °C.' }, { text: 'Measure it again at 60 °C.' }],
  measurements: [
    { id: 'r20', name: 'Resistance at 20 °C', unit: 'Ω' },
    { id: 'r60', name: 'Resistance at 60 °C', unit: 'Ω' },
  ],
  resultFiles: [
    { id: 'log', description: 'Readings every 10 s', format: 'CSV with columns t_s, r_ohm', required: true },
    { id: 'setup', description: 'Drawing of the setup', format: 'PDF', required: false },
  ],
  acceptance: ['Both values are reported.'],
  safety: { hazards: [], precautions: [] },
};

const file = (name: string, answers: string | null, size = 100): FileFacts => ({
  name,
  size,
  mediaType: 'text/csv',
  sha256: 'c'.repeat(64),
  answers,
});

const photo = (n: number): FileFacts => ({
  name: `photo-${n}.jpg`,
  size: 100,
  mediaType: 'image/jpeg',
  sha256: String(n).repeat(64),
  answers: 'photo',
});
const PHOTOS = [photo(1), photo(2), photo(3)];
const listed = (file: FileFacts) => ({ name: file.name, sha256: file.sha256, size: file.size, mediaType: file.mediaType, answers: file.answers });

const draft = (change: Partial<ResultDraft> = {}): ResultDraft => ({
  ...emptyDraft(),
  summary: 'Measured with a four-wire bridge.',
  ...change,
});

const build = (change: Partial<ResultDraft> = {}, files: FileFacts[] = [file('log.csv', 'log'), ...PHOTOS]) =>
  buildManifest({ taskId: TASK, executor: EXECUTOR, protocol, draft: draft(change), files, limits: LIMITS });

describe('numbers as people write them', () => {
  it.each([
    ['998.4', 998.4],
    [' 998,4 ', 998.4],
    ['9.984e2', 998.4],
    ['−3', -3],
    ['.5', 0.5],
    ['1 000', 1000],
    ['12 500,75', 12500.75],
    ['1\u00a0234\u202f567', 1234567],
    ['0,125', 0.125],
    ['1,2345', 1.2345],
    ['1234,567', 1234.567],
  ])('reads %j', (text, value) => {
    expect(parseNumber(text)).toBe(value);
  });

  it.each(['', 'abc', '1,000.5,2', '1,2,3', '1e999', '12 Ω', '0x10', '1 2', '1e 3', '12 34', '1 0000'])('refuses %j', (text) => {
    expect(parseNumber(text)).toBeNull();
  });

  // One and a bit to some, over a thousand to others: a result is handed in once, so it is not guessed.
  it.each(['1,234', '-12,345', '999,000', '1,234.5', '1.234,5'])('does not guess at %j', (text) => {
    expect(readNumber(text)).toBe('two-readings');
    expect(readAs(text)).toBe('can be read two ways');
  });

  it('says how a number was read when that is not what was typed', () => {
    expect(readAs('998,4')).toBe('read as 998.4');
    expect(readAs('12 500')).toBe('read as 12500');
    expect(readAs('9.984e2')).toBe('read as 998.4');
    expect(readAs('1.50')).toBe('read as 1.5');
    expect(readAs('998.4')).toBeNull();
    expect(readAs(' −3 ')).toBeNull();
    expect(readAs('')).toBeNull();
    expect(readAs('abc')).toBeNull();
  });
});

describe('a result manifest from the form', () => {
  it('names the task and the executor, and keeps only what was filled in', () => {
    const built = build({
      conditions: ' 21 °C, 40 % humidity ',
      deviations: ['Used a 0.1 % resistor.', '  '],
      measurements: {
        r20: { value: '998,4', uncertainty: '0.2', note: '' },
        r60: { value: '', uncertainty: '', note: '' },
      },
    });
    expect(built.problems).toEqual([]);
    expect(built.manifest).toEqual({
      schema: 'effectors.result/1',
      taskId: TASK,
      executor: EXECUTOR,
      summary: 'Measured with a four-wire bridge.',
      deviations: ['Used a 0.1 % resistor.'],
      conditions: '21 °C, 40 % humidity',
      measurements: [{ id: 'r20', value: 998.4, unit: 'Ω', uncertainty: 0.2 }],
      files: [{ name: 'log.csv', sha256: 'c'.repeat(64), size: 100, mediaType: 'text/csv', answers: 'log' }, ...PHOTOS.map(listed)],
    });
  });

  it('takes a measurement id that every object has a property of as just an id', () => {
    const odd = { ...protocol, measurements: [{ id: 'constructor', name: 'Voltage', unit: 'V' }] };
    const run = (measurements: ResultDraft['measurements']) =>
      buildManifest({ taskId: TASK, executor: EXECUTOR, protocol: odd, draft: draft({ measurements }), files: [file('log.csv', 'log'), ...PHOTOS], limits: LIMITS });
    expect(typedFor(emptyDraft(), 'constructor')).toBeUndefined();
    expect(run({}).problems).toEqual([]);
    expect(run({}).manifest?.measurements).toEqual([]);
    expect(run({ constructor: { value: '3.1', uncertainty: '', note: '' } }).manifest?.measurements).toEqual([{ id: 'constructor', value: 3.1, unit: 'V' }]);
  });

  it('leaves `answers` out of a file nobody asked for', () => {
    const built = build({}, [file('log.csv', 'log'), file('notes.txt', null), ...PHOTOS]);
    expect(built.manifest?.files[1]).toEqual({ name: 'notes.txt', sha256: 'c'.repeat(64), size: 100, mediaType: 'text/csv' });
  });

  it('asks for three different photos of the work', () => {
    expect(build({}, [file('log.csv', 'log'), photo(1), photo(2)]).problems).toEqual([
      'Add photos of the work: at least 3, each from a different angle. There are 2 so far.',
    ]);
    expect(build({}, [file('log.csv', 'log'), photo(1), { ...photo(1), name: 'photo-2.jpg' }, { ...photo(1), name: 'photo-3.jpg' }]).problems).toEqual([
      'Add photos of the work: at least 3, each from a different angle. There is 1 so far.',
    ]);
  });

  it('says what is missing in plain words', () => {
    const built = build({ summary: '  ', measurements: { r20: { value: 'about 1k', uncertainty: '', note: '' } } }, []);
    expect(built.manifest).toBeNull();
    expect(built.problems).toEqual([
      'Describe what you did and what happened.',
      'The value of "Resistance at 20 °C" is not a number.',
      'Add photos of the work: at least 3, each from a different angle. There are none yet.',
      'A file is missing: Readings every 10 s',
    ]);
  });

  it('refuses a negative uncertainty and a note without a value', () => {
    expect(build({ measurements: { r20: { value: '998', uncertainty: '-1', note: '' } } }).problems).toEqual([
      'The uncertainty of "Resistance at 20 °C" must be zero or more.',
    ]);
    expect(build({ measurements: { r60: { value: '', uncertainty: '', note: 'drifting' } } }).problems).toEqual([
      'The value of "Resistance at 60 °C" is missing.',
    ]);
  });

  it('does not hand in a number that can be read two ways', () => {
    const built = build({ measurements: { r20: { value: '1,002', uncertainty: '0,5', note: '' } } });
    expect(built.manifest).toBeNull();
    expect(built.problems).toEqual([
      'The value of "Resistance at 20 °C" can be read two ways. Write it with a point before the decimals and nothing between thousands, like 1234.5 or 1.234.',
    ]);
  });

  it('refuses a result too large for any server to store, however it passes field by field', () => {
    // Fifty departures of two thousand characters each: every one is within its limit.
    const built = build({ deviations: Array.from({ length: 50 }, () => '測'.repeat(2000)) });
    expect(built.manifest).toBeNull();
    expect(built.problems).toEqual([expect.stringMatching(/^The result does not fit the format: document is \d+ bytes once written out; the most is 262144$/)]);
  });

  it('refuses two files with one name and files the server would not take', () => {
    expect(build({}, [file('log.csv', 'log'), file('log.csv', null), ...PHOTOS]).problems).toEqual([
      'Two files are named "log.csv". Rename one of them.',
    ]);
    expect(build({}, [file('log.csv', 'log', 1200), ...PHOTOS]).problems).toEqual([
      '"log.csv" is 1.2 kB; this server takes files up to 1.0 kB.',
    ]);
    // The photos count towards the total.
    expect(build({}, [file('log.csv', 'log', 600), file('b.csv', null, 700), ...PHOTOS]).problems).toEqual([
      'The files are 1.6 kB together; this server takes up to 1.5 kB for one result.',
    ]);
  });

  it('reports what the document format refuses', () => {
    const built = build({ summary: 'x'.repeat(9000) });
    expect(built.manifest).toBeNull();
    expect(built.problems).toHaveLength(1);
    expect(built.problems[0]).toMatch(/^The result does not fit the format: summary/);
  });
});

describe('where an executor stands with a task', () => {
  const task = { slots: 2, claimed: 1, claimDeadline: 100, submitDeadline: 200, reviewDeadline: 300, closed: false, minPaid: 0 };

  it('offers a free place until the claim deadline', () => {
    expect(stageOf(task, null, 99)).toBe('can-take');
    expect(stageOf(task, null, 100)).toBe('not-open');
    expect(stageOf({ ...task, claimed: 2 }, null, 50)).toBe('not-open');
    expect(stageOf({ ...task, closed: true }, null, 50)).toBe('not-open');
  });

  it('offers a task that asks for paid results only to a key known to have that many', () => {
    const asking = { ...task, minPaid: 2 };

    expect(stageOf(asking, null, 50, 2)).toBe('can-take');
    expect(stageOf(asking, null, 50, 5)).toBe('can-take');
    expect(stageOf(asking, null, 50, 1)).toBe('needs-record');
    // Until the record is known the task is not offered: the contract would refuse.
    expect(stageOf(asking, null, 50, null)).toBe('needs-record');
    expect(stageOf(asking, null, 50)).toBe('needs-record');
    // A task that asks for nothing is offered whatever is known.
    expect(stageOf(task, null, 50, null)).toBe('can-take');
    expect(stageOf(task, null, 50, 0)).toBe('can-take');
    // What the task asks matters only to taking it.
    expect(stageOf(asking, null, 100, 0)).toBe('not-open');
    expect(stageOf(asking, { status: 'claimed' }, 50, 0)).toBe('to-do');
  });

  it('lets a taken place be worked on until the submit deadline', () => {
    expect(stageOf(task, { status: 'claimed' }, 199)).toBe('to-do');
    expect(stageOf(task, { status: 'claimed' }, 200)).toBe('missed');
    expect(stageOf({ ...task, closed: true }, { status: 'claimed' }, 50)).toBe('missed');
  });

  it('offers the payment a little after review ends, or as soon as the customer closes the task', () => {
    expect(stageOf(task, { status: 'submitted' }, 300)).toBe('in-review');
    expect(stageOf(task, { status: 'submitted' }, 300 + CLOCK_MARGIN)).toBe('to-collect');
    expect(stageOf({ ...task, closed: true }, { status: 'submitted' }, 150)).toBe('to-collect');
    expect(stageOf(task, { status: 'paid' }, 400)).toBe('paid');
    expect(stageOf(task, { status: 'rejected' }, 400)).toBe('rejected');
  });
});

describe('the deadline scale', () => {
  const task = { firstSeen: 0, claimDeadline: 100, submitDeadline: 300, reviewDeadline: 400, closed: false };

  it('draws three equal stretches and moves the pointer through each in proportion', () => {
    expect(scaleOf(task, 0).stretches.map((stretch) => stretch.endLabel)).toEqual(['Take by', 'Hand in by', 'Review ends']);
    expect(scaleOf(task, 50)).toMatchObject({ current: 0, pointer: 1 / 6 });
    expect(scaleOf(task, 200)).toMatchObject({ current: 1, pointer: 1 / 2 });
    expect(scaleOf(task, 350)).toMatchObject({ current: 2, pointer: 5 / 6 });
  });

  it('has no pointer once review is over or the task is closed', () => {
    expect(scaleOf(task, 400)).toMatchObject({ current: null, pointer: null });
    expect(scaleOf({ ...task, closed: true }, 50)).toMatchObject({ current: null, pointer: null });
  });

  it('joins taking and working when they share a deadline', () => {
    const scale = scaleOf({ ...task, claimDeadline: 300 }, 150);
    expect(scale.stretches.map((stretch) => stretch.endLabel)).toEqual(['Take and hand in by', 'Review ends']);
    expect(scale).toMatchObject({ current: 0, pointer: 1 / 4 });
  });

  it('copes with a task first seen after its claim deadline, and with a clock behind the start', () => {
    expect(scaleOf({ ...task, firstSeen: 250 }, 250)).toMatchObject({ start: 100, current: 1, pointer: (1 + 150 / 200) / 3 });
    expect(scaleOf({ ...task, firstSeen: 10 }, 5)).toMatchObject({ current: 0, pointer: 0 });
  });
});

describe('the scale in words', () => {
  // Listed at 0, taken by 100, handed in by 300, review until 400; two places.
  const timed = { firstSeen: 0, claimDeadline: 100, submitDeadline: 300, reviewDeadline: 400, closed: false, slots: 2, claimed: 0, submitted: 0 };
  const span = (seconds: number) => `${seconds} s`;

  it('counts down to the next deadline', () => {
    expect(nowInWords(timed, 40, span)).toBe('60 s left to take the task.');
    expect(nowInWords({ ...timed, claimed: 1 }, 150, span)).toBe('150 s left to hand in results.');
    expect(nowInWords({ ...timed, claimed: 1, submitted: 0 }, 320, span)).toBe('80 s of review left.');
    expect(nowInWords({ ...timed, claimDeadline: 300 }, 40, span)).toBe('260 s left to take the task and hand in a result.');
  });

  it('does not offer a task whose places are all taken', () => {
    expect(nowInWords({ ...timed, claimed: 2 }, 40, span)).toBe('Every place is taken. 260 s left to hand in results.');
  });

  it('says review has begun once no more results can come, whatever the clock shows', () => {
    const begun = 'No more results can be handed in, so review has begun.';
    expect(nowInWords({ ...timed, claimed: 2, submitted: 2 }, 40, span)).toBe(`${begun} 360 s of review left.`);
    // The time to take the task is over and everyone who took it has handed in.
    expect(nowInWords({ ...timed, claimed: 1, submitted: 1 }, 150, span)).toBe(`${begun} 250 s of review left.`);
  });

  it('says how it ended', () => {
    expect(nowInWords(timed, 400, span)).toBe('Review is over.');
    expect(nowInWords({ ...timed, closed: true }, 40, span)).toBe('The customer ended review early.');
  });
});

describe('failures in plain words', () => {
  it("says a contract's refusal as one", () => {
    // What the server answers when the contract refuses a call it was asked to send.
    expect(errorMessage(new Error('The contract refuses this call: Result already submitted'))).toBe(
      'The contract refuses this call: Result already submitted',
    );
    // viem's errors carry pages of detail; the first line says it.
    expect(errorMessage({ shortMessage: 'HTTP request failed.', message: 'HTTP request failed.\n\nURL: …\nDetails: …' })).toBe(
      'HTTP request failed.',
    );
    expect(errorMessage(new Error('', { cause: new Error('connection reset') }))).toBe('connection reset');
    expect(errorMessage(undefined)).toBe('Unknown error');
  });
});

describe('the docs', () => {
  it('list every page once, in groups', () => {
    const ids = DOCS.map((doc) => doc.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(DOC_GROUPS.every((group) => group.docs.length > 0)).toBe(true);
    expect(ids.every(isDocId)).toBe(true);
    expect(isDocId('market')).toBe(false);
    // The groups follow the roles on the page that shows how the market works, and end with what is for everyone.
    expect(DOC_GROUPS.map((group) => group.who)).toEqual([...ROLES.map((role) => role.tab), null]);
    expect(DOC_GROUPS.map((group) => group.title)).toEqual([...ROLES.map((role) => `If you ${role.tab}`), 'For everyone']);
    // Each role on that page leads to the first page of its group, if it leads anywhere.
    ROLES.forEach((role, at) => role.guide && expect(DOC_GROUPS[at]!.docs[0]!.id).toBe(role.guide));
  });
});

describe('pages behind the #', () => {
  it('finds the page', () => {
    expect(parseRoute('')).toEqual({ page: 'landing' });
    expect(parseRoute('#')).toEqual({ page: 'landing' });
    expect(parseRoute('#/intro')).toEqual({ page: 'landing' });
    expect(parseRoute('#/how')).toEqual({ page: 'how' });
    expect(parseRoute('#/docs')).toEqual({ page: 'docs', doc: null });
    expect(parseRoute('#/docs/')).toEqual({ page: 'docs', doc: null });
    expect(parseRoute('#/docs/agents')).toEqual({ page: 'docs', doc: 'agents' });
    expect(parseRoute('#/docs/servers/')).toEqual({ page: 'docs', doc: 'servers' });
    for (const doc of DOCS) expect(parseRoute(links.docs(doc.id))).toEqual({ page: 'docs', doc: doc.id });
    expect(parseRoute(links.docs())).toEqual({ page: 'docs', doc: null });
    expect(parseRoute('#/docs/other')).toEqual({ page: 'unknown' });
    expect(parseRoute('#/docs/agents/more')).toEqual({ page: 'unknown' });
    expect(parseRoute('#/')).toEqual({ page: 'tasks' });
    expect(parseRoute('#/work')).toEqual({ page: 'work' });
    // The page that was called About this market is now part of the docs, and its old address still leads to it.
    expect(parseRoute('#/market/')).toEqual({ page: 'docs', doc: 'this-server' });
    expect(parseRoute(`#/tasks/${TASK}`)).toEqual({ page: 'task', id: TASK });
  });

  it('does not take anything else for a page', () => {
    expect(parseRoute('#/tasks/not-a-task')).toEqual({ page: 'unknown' });
    expect(parseRoute(`#/tasks/${TASK}/extra`)).toEqual({ page: 'unknown' });
    expect(parseRoute('#your-result')).toEqual({ page: 'unknown' });
  });
});

describe('spans and sizes', () => {
  it('names a span of time by its two largest units', () => {
    expect(formatSpan(45)).toBe('45 s');
    expect(formatSpan(600)).toBe('10 min');
    expect(formatSpan(3600)).toBe('1 h');
    expect(formatSpan(7800)).toBe('2 h 10 min');
    expect(formatSpan(86_400 + 3 * 3600)).toBe('1 day 3 h');
    expect(formatSpan(12 * 86_400 + 3600)).toBe('12 days');
    expect(untilText(100, 100)).toBe('passed');
    expect(untilText(160, 100)).toBe('in 1 min');
  });

  it('names a size', () => {
    expect(formatBytes(1)).toBe('1 byte');
    expect(formatBytes(820)).toBe('820 bytes');
    expect(formatBytes(1400)).toBe('1.4 kB');
    expect(formatBytes(64 * 1024 * 1024)).toBe('67 MB');
    expect(formatBytes(999_999)).toBe('1.0 MB');
  });
});
