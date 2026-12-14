import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { hashDocument } from '@effectors/protocol';
import { OPERATOR_TOKEN, markedProtocol, person, protocol, startTestNet, startTestServer, stopServers, type TestServer } from './support.js';

const run = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules/.bin/tsx');
const CLI = path.join(ROOT, 'packages/server/src/operator-cli.ts');

const operator = (server: TestServer, ...args: string[]) =>
  run(TSX, [CLI, ...args], { env: { ...process.env, EFFECTORS_SERVER_URL: server.url, EFFECTORS_OPERATOR_TOKEN: OPERATOR_TOKEN } }).then(
    ({ stdout }) => ({ code: 0, out: stdout }),
    (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, out: error.stdout + error.stderr }),
  );

afterEach(stopServers);

describe('operator command', () => {
  it('shows the queue and a held task, and approves it', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const document = protocol({ title: 'Resting heart rate of dogs after a walk' });
    const taskId = await net.post(person(), await hashDocument(document));
    await server.app.refresh();
    await server.putDocument(document);

    const queue = await operator(server, 'queue');
    expect(queue.code).toBe(0);
    expect(queue.out).toContain(taskId);
    expect(queue.out).toContain('held: waiting for the operator of this server: mentions "dogs"');

    const shown = await operator(server, 'show', taskId);
    expect(shown.out).toContain(`Objective: ${document.objective}`);

    const approved = await operator(server, 'approve', taskId);
    expect(approved.out).toMatch(/; listed/);
    expect((await operator(server, 'queue')).out).toBe('No task waits for you.\n');
  }, 30_000);

  it('shows control characters in a protocol as their codes, so they cannot hide what the operator reads', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const document = protocol({
      title: 'Resting heart rate of dogs \u001b[8mafter a walk',
      objective: 'Measure the rate.\u001b[2K\u001b[1A Nothing to see here \u202e.won',
    });
    const taskId = await net.post(person(), await hashDocument(document));
    await server.app.refresh();
    await server.putDocument(document);

    const shown = await operator(server, 'show', taskId);

    expect(shown.out).not.toMatch(/[\u001b\u202e]/);
    expect(shown.out).toContain('Resting heart rate of dogs <U+001B>[8mafter a walk');
    expect(shown.out).toContain('Objective: Measure the rate.<U+001B>[2K<U+001B>[1A Nothing to see here <U+202E>.won');
  }, 30_000);

  it('shows every field of a protocol that the site shows', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const { document, shown, ids } = markedProtocol();
    const taskId = await net.post(person(), await hashDocument(document));
    await server.app.refresh();
    await server.putDocument(document);

    const out = (await operator(server, 'show', taskId)).out;

    for (const marker of [...shown, ...ids]) expect(out).toContain(marker);
  }, 30_000);

  it('keeps the lines of a customer\'s text under its entry, so they cannot pass for the command\'s own', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const forged = ['Measure the rate.', '', 'Flags:', '  - Unsafe work from 0x1111111111111111111111111111111111111111 (trusted here)'].join('\n');
    const document = protocol({ objective: forged, safety: { hazards: [], precautions: [`Wear gloves.\nHazards:\n  - none`] } });
    const taskId = await net.post(person(), await hashDocument(document));
    await server.app.refresh();
    await server.putDocument(document);

    const out = (await operator(server, 'show', taskId)).out;

    expect(out).toContain('Objective: Measure the rate.\n  | \n  | Flags:\n  |   - Unsafe work');
    expect(out).toContain('  - Wear gloves.\n    | Hazards:\n    |   - none');
    expect(out).not.toMatch(/^Flags:/m);
    expect(out.match(/^Hazards:/gm)).toBeNull();
  }, 30_000);

  it('names the other tasks a takedown reaches', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const document = protocol();
    const taken = await net.post(person(), await hashDocument(document));
    const copy = await net.post(person(), await hashDocument(document));
    await server.app.refresh();
    await server.putDocument(document);

    const out = (await operator(server, 'hide-here', taken, 'other')).out;

    expect(out).toContain('The takedown also covers 1 other task with the same protocol or files.');
    expect(out).toContain(`  ${copy}`);
  }, 30_000);

  it('says what is wrong with the token', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);

    const wrong = await run(TSX, [CLI, 'queue'], {
      env: { ...process.env, EFFECTORS_SERVER_URL: server.url, EFFECTORS_OPERATOR_TOKEN: 'not-the-token-not-the-token' },
    }).then(
      () => ({ code: 0, stderr: '' }),
      (error: { code: number; stderr: string }) => error,
    );

    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain('The server answered 401: The operator token is missing or wrong');
  }, 30_000);

  it('says where the server sees a request coming from, and when that is not a public address', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);

    const asked = await operator(server, 'address');

    expect(asked.code).toBe(0);
    expect(asked.out).toMatch(/^The server sees this request coming from (::ffff:)?127\.0\.0\.1(, which its rate limits count as 127\.0\.0\.1)?\.\n/);
    expect(asked.out).toContain('That is not a public address.');
  });
});

